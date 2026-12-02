import type { ChildProcess } from 'node:child_process'

import type { LocalLlmDownloadProgress, LocalLlmServerStatus } from '../../../shared/eventa/local-llm'

import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { Buffer } from 'node:buffer'
import { exec, execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync, promises as fs } from 'node:fs'
import { promisify } from 'node:util'

import yauzl from 'yauzl'

import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { app, BrowserWindow, ipcMain } from 'electron'
import { isMacOS, isWindows } from 'std-env'

import {
  electronLocalLlmCancelDownload,
  electronLocalLlmDeleteModel,
  electronLocalLlmDownloadModel,
  electronLocalLlmGetDownloadedModels,
  electronLocalLlmGetStatus,
  electronLocalLlmProgressEvent,
  electronLocalLlmStartServer,
  electronLocalLlmStopServer,
  electronLocalLlmWaitUntilReady,
} from '../../../shared/eventa/local-llm'
import { onAppBeforeQuit } from '../../libs/bootkit/lifecycle'

// Paths configuration
const USER_DATA_DIR = app.getPath('userData')
const BIN_DIR = path.join(USER_DATA_DIR, 'bin')
const MODELS_DIR = path.join(USER_DATA_DIR, 'models')
const PORT = 39000

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function probeModelsEndpoint(): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/v1/models`, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.setTimeout(2_000, () => {
      req.destroy()
      resolve(false)
    })
  })
}

async function waitUntilModelsEndpointReady(timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await probeModelsEndpoint()
    if (ready)
      return true
    await sleep(pollMs)
  }
  return false
}

/** llama-server context window. AIRI chat history is larger than 2048 tokens. */
const DEFAULT_CONTEXT_SIZE = 16_384

function resolveContextSize(): number {
  const raw = process.env.AIRI_LOCAL_LLM_CTX_SIZE
  if (!raw)
    return DEFAULT_CONTEXT_SIZE
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 2048)
    return DEFAULT_CONTEXT_SIZE
  return parsed
}

const EXPECTED_BIN_VERSION = isWindows ? 'b9391-vulkan' : 'b4800'
const VERSION_FILE = path.join(BIN_DIR, 'version.txt')

// Binary URL definition based on platform
function getBinaryUrl(): string {
  const base = 'https://github.com/ggerganov/llama.cpp/releases/download/b4800/'
  if (isWindows) {
    return 'https://github.com/ggml-org/llama.cpp/releases/download/b9391/llama-b9391-bin-win-vulkan-x64.zip'
  }
  if (isMacOS) {
    // Determine Apple Silicon vs Intel
    const arch = os.arch()
    if (arch === 'arm64') {
      return `${base}llama-b4800-bin-macos-arm64.zip`
    }
    return `${base}llama-b4800-bin-macos-x64.zip`
  }
  // Linux fallback
  return `${base}llama-b4800-bin-ubuntu-x64.zip`
}

function getBinaryName(): string {
  return isWindows ? 'llama-server.exe' : 'llama-server'
}

function getBinaryPath(): string {
  return path.join(BIN_DIR, getBinaryName())
}

// Global state
let serverProcess: ChildProcess | null = null
let isStartingServer = false
let currentStatusState: LocalLlmServerStatus['state'] = 'idle'
let currentActiveModel: string | null = null
let currentDownloadAbortController: AbortController | null = null
let lastError: string | undefined
let currentDownloadProgress: LocalLlmDownloadProgress | null = null

const execFileAsync = promisify(execFile)

function killAllZombies(): Promise<void> {
  return new Promise((resolve) => {
    const cmd = isWindows ? 'taskkill /f /im llama-server.exe' : 'killall llama-server'
    exec(cmd, () => {
      resolve()
    })
  })
}

async function getBestDeviceIndex(): Promise<string | null> {
  const binaryPath = getBinaryPath()
  if (!existsSync(binaryPath)) {
    return null
  }
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--list-devices'], { cwd: BIN_DIR })
    const lines = stdout.split('\n')
    const devices: { id: string, name: string, isDiscrete: boolean }[] = []

    for (const line of lines) {
      const parts = line.split(':')
      if (parts.length >= 2) {
        const left = parts[0].trim()
        const right = parts.slice(1).join(':').trim()
        const match = left.match(/^(?:Vulkan|CUDA|sycl)?(\d+)$/i)
        if (match) {
          const name = right.toLowerCase()
          const isDiscrete = name.includes('nvidia')
            || name.includes('geforce')
            || name.includes('rtx')
            || name.includes('gtx')
            || name.includes('radeon')
            || name.includes('amd')
            || name.includes('arc')
          devices.push({ id: left, name: right, isDiscrete })
        }
      }
    }

    const discrete = devices.find(d => d.isDiscrete)
    if (discrete) {
      console.info(`[Local LLM] Selected discrete GPU: ${discrete.name} (ID ${discrete.id})`)
      return discrete.id
    }

    if (devices.length > 0) {
      console.info(`[Local LLM] No discrete GPU found, defaulting to device: ${devices[0].name} (ID ${devices[0].id})`)
      return devices[0].id
    }
  }
  catch (err) {
    console.warn('[Local LLM] Failed to query devices for GPU selection:', err)
  }
  return null
}

// Helper to unzip
function extractZip(zipPath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err)
        return reject(err)
      zipfile.readEntry()
      zipfile.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          // Directory, skip or create
          zipfile.readEntry()
        }
        else {
          // File, check if it's the server binary or related necessary files
          const baseName = path.basename(entry.fileName)
          if (baseName.endsWith('.dll') || baseName.endsWith('.exe') || baseName.includes('llama')) {
            zipfile.openReadStream(entry, (err, readStream) => {
              if (err)
                return reject(err)
              const writePath = path.join(destDir, baseName)
              const writeStream = createWriteStream(writePath)
              readStream.pipe(writeStream)
              writeStream.on('close', () => {
                // Ensure executable permissions on POSIX
                if (!isWindows) {
                  fs.chmod(writePath, 0o755).catch(() => {})
                }
                zipfile.readEntry()
              })
            })
          }
          else {
            zipfile.readEntry()
          }
        }
      })
      zipfile.on('end', () => resolve())
      zipfile.on('error', err => reject(err))
    })
  })
}

// Helper to ensure correct binary version exists
async function ensureBinary(signal?: AbortSignal, onProgress?: (downloaded: number, total: number) => void): Promise<void> {
  const binaryPath = getBinaryPath()
  if (existsSync(binaryPath)) {
    return
  }

  // Ensure directories exist
  await fs.mkdir(USER_DATA_DIR, { recursive: true })
  await fs.mkdir(BIN_DIR, { recursive: true })

  const binaryUrl = getBinaryUrl()
  const zipTempPath = path.join(BIN_DIR, 'llama_bin.zip')

  const res = await fetch(binaryUrl, { signal })
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download binary from ${binaryUrl}`)
  }

  const fileStream = createWriteStream(zipTempPath)
  const reader = res.body.getReader()
  let downloaded = 0
  const total = Number(res.headers.get('content-length') || 0)

  while (true) {
    const { done, value } = await reader.read()
    if (done)
      break
    fileStream.write(Buffer.from(value))
    downloaded += value.length
    if (onProgress) {
      onProgress(downloaded, total)
    }
  }
  fileStream.end()

  // Extract binary zip
  await extractZip(zipTempPath, BIN_DIR)
  await fs.unlink(zipTempPath).catch(() => {})

  // Write version file to make sure it's marked as correct
  await fs.writeFile(VERSION_FILE, EXPECTED_BIN_VERSION, 'utf8').catch(() => {})
}

type MainContext = ReturnType<typeof createContext>['context']

// Service implementation
export function setupLocalLlmService(context: MainContext): void {
  // Ensure directories exist and verify version on startup
  ;(async () => {
    try {
      await fs.mkdir(BIN_DIR, { recursive: true })
      await fs.mkdir(MODELS_DIR, { recursive: true })

      let currentVersion = ''
      if (existsSync(VERSION_FILE)) {
        currentVersion = (await fs.readFile(VERSION_FILE, 'utf8')).trim()
      }
      if (currentVersion !== EXPECTED_BIN_VERSION) {
        console.info(`[Local LLM Service] Version mismatch (found: "${currentVersion}", expected: "${EXPECTED_BIN_VERSION}"). Cleaning bin directory.`)
        const binaryPath = getBinaryPath()
        if (existsSync(binaryPath)) {
          await fs.unlink(binaryPath).catch(() => {})
        }
        if (isWindows) {
          const files = await fs.readdir(BIN_DIR).catch(() => [] as string[])
          for (const file of files) {
            if (file.endsWith('.dll') || file.endsWith('.exe')) {
              await fs.unlink(path.join(BIN_DIR, file)).catch(() => {})
            }
          }
        }
        await fs.writeFile(VERSION_FILE, EXPECTED_BIN_VERSION, 'utf8').catch(() => {})
      }
    }
    catch (err) {
      console.error('[Local LLM Service] Failed to initialize directories or check version:', err)
    }
  })()

  // NOTICE:
  // An unbound Eventa main context sends only to the sender of an incoming call.
  // Download progress has no call sender, so each open window needs a bound context.
  // Source: @moeru/eventa/adapters/electron/main createContext.
  const progressContexts = new WeakMap<BrowserWindow, ReturnType<typeof createContext>>()

  const emitProgress = (payload: LocalLlmDownloadProgress) => {
    currentDownloadProgress = payload
    if (payload.status === 'completed' || payload.status === 'failed') {
      setTimeout(() => {
        if (currentDownloadProgress === payload)
          currentDownloadProgress = null
      }, 5000)
    }
    for (const window of BrowserWindow.getAllWindows()) {
      let target = progressContexts.get(window)
      if (!target) {
        target = createContext(ipcMain, window, { onlySameWindow: true })
        progressContexts.set(window, target)
      }
      void target.context.emit(electronLocalLlmProgressEvent, payload).catch(error => console.warn('[Local LLM] Failed to publish progress:', error))
    }
  }

  // Get current runner status
  defineInvokeHandler(context, electronLocalLlmGetStatus, async (): Promise<LocalLlmServerStatus> => {
    // A live server process outranks a download state. Chat polls this
    // snapshot and must not flash "starting" while a model downloads.
    const state = serverProcess && !serverProcess.killed && currentStatusState === 'downloading_binary'
      ? 'running'
      : currentStatusState
    return {
      state,
      binaryExists: existsSync(getBinaryPath()),
      activeModel: currentActiveModel,
      port: PORT,
      error: lastError,
      downloadProgress: currentDownloadProgress,
    }
  })

  defineInvokeHandler(context, electronLocalLlmWaitUntilReady, async (payload) => {
    const timeoutMs = payload?.timeoutMs ?? 120_000
    const pollMs = payload?.pollMs ?? 1_000
    return waitUntilModelsEndpointReady(timeoutMs, pollMs)
  })

  // List downloaded GGUF files
  defineInvokeHandler(context, electronLocalLlmGetDownloadedModels, async (): Promise<string[]> => {
    try {
      if (!existsSync(MODELS_DIR))
        return []
      const files = await fs.readdir(MODELS_DIR)
      return files.filter(f => f.endsWith('.gguf'))
    }
    catch {
      return []
    }
  })

  // Download a GGUF model (and binary if missing)
  defineInvokeHandler(context, electronLocalLlmDownloadModel, async (payload) => {
    if (!payload?.modelId || !payload?.repo || !payload?.filename) {
      throw new Error('Missing download parameters')
    }

    if (currentDownloadAbortController) {
      throw new Error('A download is already in progress')
    }

    currentDownloadAbortController = new AbortController()
    const signal = currentDownloadAbortController.signal
    const modelSavePath = path.join(MODELS_DIR, payload.filename)
    let fileStream: ReturnType<typeof createWriteStream> | null = null

    // Keep a running server marked running. Download progress uses downloadProgress only.
    const markDownloadState = () => {
      if (!serverProcess)
        currentStatusState = 'downloading_binary'
    }
    const restoreStateAfterDownload = (failed: boolean) => {
      if (serverProcess) {
        currentStatusState = 'running'
        return
      }
      currentStatusState = failed ? 'error' : 'idle'
    }

    try {
      // 1. Download and extract binary if missing
      const binaryPath = getBinaryPath()
      if (!existsSync(binaryPath)) {
        markDownloadState()
        emitProgress({
          modelId: payload.modelId,
          status: 'downloading',
          bytesDownloaded: 0,
          totalBytes: 100,
          progress: 5,
          speedMb: 0,
        })

        await ensureBinary(signal, (downloaded, total) => {
          emitProgress({
            modelId: payload.modelId,
            status: 'downloading',
            bytesDownloaded: downloaded,
            totalBytes: total || downloaded,
            progress: total ? Math.round((downloaded / total) * 30) : 15, // Mapping bin download to 0-30%
            speedMb: 0,
          })
        })
      }

      // 2. Download the actual model file
      markDownloadState()
      const downloadUrl = `https://hf-mirror.com/${payload.repo}/resolve/main/${payload.filename}`

      const res = await fetch(downloadUrl, { signal })
      if (!res.ok || !res.body) {
        throw new Error(`Failed to download model from ${downloadUrl}`)
      }

      fileStream = createWriteStream(modelSavePath)
      fileStream.on('error', (err) => {
        console.info('[Local LLM Service] Download stream error (safe to ignore if cancelled):', err.message)
      })
      const reader = res.body.getReader()
      let downloaded = 0
      const total = Number(res.headers.get('content-length') || 0)
      let lastTime = Date.now()
      let lastBytes = 0

      while (true) {
        if (signal.aborted || fileStream.destroyed)
          break
        const { done, value } = await reader.read()
        if (done)
          break
        if (signal.aborted || fileStream.destroyed)
          break
        fileStream.write(Buffer.from(value))
        downloaded += value.length

        const now = Date.now()
        const duration = (now - lastTime) / 1000
        let speed = 0
        if (duration >= 0.5) {
          const bytesDiff = downloaded - lastBytes
          speed = (bytesDiff / (1024 * 1024)) / duration
          lastBytes = downloaded
          lastTime = now
        }

        emitProgress({
          modelId: payload.modelId,
          status: 'downloading',
          bytesDownloaded: downloaded,
          totalBytes: total || downloaded,
          progress: total ? Math.round(30 + (downloaded / total) * 70) : 50, // Mapping model download to 30-100%
          speedMb: Math.round(speed * 10) / 10,
        })
      }

      if (fileStream && !fileStream.destroyed) {
        fileStream.end()
      }

      if (signal.aborted) {
        throw new DOMException('The user aborted a request.', 'AbortError')
      }

      emitProgress({
        modelId: payload.modelId,
        status: 'completed',
        bytesDownloaded: downloaded,
        totalBytes: downloaded,
        progress: 100,
        speedMb: 0,
      })
      restoreStateAfterDownload(false)
    }
    catch (err: any) {
      if (fileStream) {
        fileStream.destroy()
      }
      if (existsSync(modelSavePath)) {
        await fs.unlink(modelSavePath).catch(() => {})
      }

      if (err.name === 'AbortError') {
        lastError = 'Download cancelled'
      }
      else {
        lastError = err.message
      }
      emitProgress({
        modelId: payload.modelId,
        status: 'failed',
        bytesDownloaded: 0,
        totalBytes: 0,
        progress: 0,
        speedMb: 0,
        error: lastError,
      })
      restoreStateAfterDownload(true)
    }
    finally {
      currentDownloadAbortController = null
    }
  })

  // Delete a downloaded GGUF file
  defineInvokeHandler(context, electronLocalLlmDeleteModel, async (payload) => {
    if (!payload?.modelId)
      return
    const modelPath = path.join(MODELS_DIR, payload.modelId)
    if (existsSync(modelPath)) {
      await fs.unlink(modelPath)
    }
  })

  // Cancel a download in progress
  defineInvokeHandler(context, electronLocalLlmCancelDownload, async () => {
    if (currentDownloadAbortController) {
      currentDownloadAbortController.abort()
    }
  })

  // Start the server with a specific GGUF model
  defineInvokeHandler(context, electronLocalLlmStartServer, async (payload) => {
    if (!payload?.modelId) {
      throw new Error('Model ID is required')
    }

    // Keep a healthy server for the same GGUF. Onboarding Run + cold-start
    // auto-start both call this; a restart would kill the working process.
    if (
      serverProcess
      && !serverProcess.killed
      && currentStatusState === 'running'
      && currentActiveModel === payload.modelId
    ) {
      return
    }

    if (isStartingServer) {
      console.warn('[Local LLM Service] Start server already in progress. Ignoring request.')
      return
    }

    isStartingServer = true
    try {
      // Validate the GGUF before killing the running server so a bad switch
      // does not leave the user with no server until they pick a valid model.
      const modelPath = path.join(MODELS_DIR, payload.modelId)
      if (!existsSync(modelPath)) {
        currentStatusState = 'error'
        lastError = `Model file not found: ${payload.modelId}`
        throw new Error(lastError)
      }

      if (serverProcess) {
        // Stop old server first
        serverProcess.kill()
        serverProcess = null
      }
      await killAllZombies()

      currentStatusState = 'starting'
      currentActiveModel = payload.modelId
      lastError = undefined

      const binaryPath = getBinaryPath()
      if (!existsSync(binaryPath)) {
        // If binary is missing, auto-download it!
        currentStatusState = 'downloading_binary'
        emitProgress({
          modelId: payload.modelId,
          status: 'downloading',
          bytesDownloaded: 0,
          totalBytes: 100,
          progress: 10,
          speedMb: 0,
        })

        try {
          await ensureBinary(undefined, (downloaded, total) => {
            emitProgress({
              modelId: payload.modelId,
              status: 'downloading',
              bytesDownloaded: downloaded,
              totalBytes: total || downloaded,
              progress: total ? Math.round((downloaded / total) * 90) : 50,
              speedMb: 0,
            })
          })
          emitProgress({
            modelId: payload.modelId,
            status: 'completed',
            bytesDownloaded: 100,
            totalBytes: 100,
            progress: 100,
            speedMb: 0,
          })
          currentStatusState = 'starting'
        }
        catch (err: any) {
          currentStatusState = 'error'
          lastError = `Failed to download engine binary: ${err.message}`
          throw err
        }
      }

      // Double check ggml.dll on Windows
      const ggmlPath = path.join(BIN_DIR, 'ggml.dll')
      if (isWindows && !existsSync(ggmlPath) && existsSync(binaryPath)) {
        await fs.unlink(binaryPath).catch(() => {})
        currentStatusState = 'error'
        lastError = 'Missing companion engine files. Please run the model again to repair the server installation.'
        throw new Error(lastError)
      }

      const bestDevice = await getBestDeviceIndex()
      const args = [
        '--model',
        modelPath,
        '--port',
        String(PORT),
        '--ctx-size',
        String(resolveContextSize()),
        '--n-gpu-layers',
        '99',
      ]
      if (bestDevice !== null) {
        args.push('--device', String(bestDevice))
      }

      console.info(`[Local LLM Service] Spawning ${binaryPath} with args:`, args)
      serverProcess = spawn(binaryPath, args, {
        cwd: BIN_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const markRunningFromLog = (line: string) => {
        // NOTICE:
        // llama.cpp b9391+ logs "server is listening" on stderr.
        // Older builds logged "HTTP server listening" (often on stdout).
        // Source: local spawn of bin/llama-server.exe on Windows Vulkan builds.
        // Removal condition: when AIRI pins a llama.cpp build with a stable ready IPC.
        const ready = line.includes('server is listening') || line.includes('HTTP server listening')
        if (!ready)
          return
        currentStatusState = 'running'
        currentActiveModel = payload.modelId
        lastError = undefined
      }

      serverProcess.stdout?.on('data', (data: Buffer) => {
        const line = data.toString()
        console.info(`[Local LLM stdout] ${line.trim()}`)
        markRunningFromLog(line)
      })

      serverProcess.stderr?.on('data', (data: Buffer) => {
        const line = data.toString()
        console.warn(`[Local LLM stderr] ${line.trim()}`)
        markRunningFromLog(line)
      })

      serverProcess.on('error', (err: Error) => {
        console.error('[Local LLM process error]', err)
        currentStatusState = 'error'
        lastError = err.message
        currentActiveModel = null
      })

      serverProcess.on('exit', (code: number | null) => {
        console.info(`[Local LLM exit] Process exited with code ${code}`)
        serverProcess = null
        if (currentStatusState === 'starting' || currentStatusState === 'running') {
          currentStatusState = code === 0 ? 'stopped' : 'error'
          if (code !== 0 && code !== null)
            lastError = `Local LLM server exited with code ${code}`
        }
        else {
          currentStatusState = 'stopped'
        }
        currentActiveModel = null
      })

      // Fallback when log text changes again: if the process is still alive,
      // treat it as running so onboarding Continue is not stuck forever.
      setTimeout(() => {
        if (currentStatusState === 'starting' && serverProcess && !serverProcess.killed) {
          currentStatusState = 'running'
          currentActiveModel = payload.modelId
        }
      }, 8000)
    }
    finally {
      isStartingServer = false
    }
  })

  // Stop the server
  defineInvokeHandler(context, electronLocalLlmStopServer, async () => {
    if (serverProcess) {
      serverProcess.kill()
      serverProcess = null
    }
    await killAllZombies()
    currentStatusState = 'stopped'
    currentActiveModel = null
  })

  // Hook cleanup on app exit
  onAppBeforeQuit(async () => {
    if (serverProcess) {
      console.info('[Local LLM Service] Stopping local server process on quit')
      serverProcess.kill()
      serverProcess = null
    }
    await killAllZombies()
  })
}
