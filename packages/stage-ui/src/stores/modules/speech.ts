import type { SpeechOutput, TurnRef } from '@proj-airi/core-agent'
import type { SpeechProviderWithExtraOptions } from '@xsai-ext/providers/utils'
import type {} from 'pinia-plugin-synced'

import type { AudioConsoleSettings, AudioConsoleUstSettings } from '../../libs/speech/voice-profile'
import type { AiriExtension } from '../../types/airiCard'
import type { VoiceCatalogConfiguration, VoiceCatalogIdentity, VoiceInfo } from '../providers/provider'

import { errorMessageFrom } from '@moeru/std'
import { useLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { getCachedWebGPUCapabilities } from '@proj-airi/stage-shared/webgpu'
import { refManualReset } from '@vueuse/core'
import { generateSpeech } from '@xsai/generate-speech'
import { isEqual } from 'es-toolkit'
import { defineStore, getActivePinia, storeToRefs } from 'pinia'
import { computed, hasInjectionContext, inject, onScopeDispose, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toXml } from 'xast-util-to-xml'
import { x } from 'xastscript'

import { recordSpeechModelRecent } from '../../composables/chat/popover-model-recents'
import { useInferenceStatus } from '../../composables/use-inference-status'
import { collectChatProviderErrorDetail } from '../../libs/chat-provider-error-message'
import { cancelKokoroModelLoad } from '../../libs/inference/adapters/kokoro'
import { publishKokoroDownloadProgress, registerKokoroDownloadProgressSetter } from '../../libs/inference/kokoro-download-progress'
import { isKokoroSpeechModelDownloaded } from '../../libs/inference/kokoro-speech-model-download-state'
import { injectKeyPiniaSynced } from '../../libs/pinia/synced-context'
import { getDefinedProvider } from '../../libs/providers/providers'
import { OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, pickOfficialSpeechVoice } from '../../libs/providers/providers/official'
import { streamSpeech } from '../../libs/speech/streaming-pipeline'
import { createDefaultAudioConsoleSettings, VIRTUAL_AUDIO_STUDIO_PROVIDER_ID } from '../../libs/speech/voice-profile'
import { getDefaultKokoroModel, kokoroInferenceStatusIdForSpeechModel } from '../../workers/kokoro/constants'
import { stripPromptTimePrefix } from '../chat/datetime-prefix'
import { useProviderConfigStore } from '../providers/config'
import { plainSyncedValue, useProviderStore } from '../providers/provider'
import { EMPTY_SPEECH_PROVIDER_CONFIG, resolveChatSpeechSelection } from './speech-selection'

function readLegacyAudioConsoleSettings(): Partial<AudioConsoleSettings> {
  if (typeof localStorage === 'undefined')
    return {}

  const raw = localStorage.getItem('settings/speech/audio-console')
  if (!raw)
    return {}

  try {
    return JSON.parse(raw) as AudioConsoleSettings
  }
  catch {
    return {}
  }
}

export function toSignedPercent(value: number): string {
  if (value > 0)
    return `+${value}%`
  if (value < 0)
    return `-${Math.abs(value)}%`
  return '0%'
}

interface SpeechInputOptions {
  text: string
  voice: VoiceInfo
  providerConfig?: Record<string, unknown>
  forceSSML?: boolean
  supportsSSML?: boolean
}

interface SpeechInput {
  input: string
  providerConfig: Record<string, unknown>
}

interface SpeechAnalytics {
  trigger: 'auto' | 'manual'
  source: 'chat_auto_tts' | 'manual_preview' | 'settings_test'
  voice_type?: 'official_default' | 'official_selected' | 'custom_configured' | 'voice_pack'
  turn_id?: string
}

// Request status belongs to this renderer's RPC wait, not to replicated speech settings.
const useSpeechCatalogRequests = defineStore('speech-catalog-requests', () => {
  const status = refManualReset<Record<string, { loading: boolean, error: string | null, model?: string }>>(() => ({}))
  return { status }
})

// Only speech's leader actions write this store. Settings proposals cannot
// replace catalogs or roll back the reset generation. A new leader inherits both.
export const useSpeechCatalog = defineStore('speech-catalog', () => {
  const availableVoices = refManualReset<Record<string, VoiceInfo[]>>(() => ({}))
  const voiceCatalogIdentities = refManualReset<Record<string, VoiceCatalogIdentity>>(() => ({}))
  const resetGeneration = refManualReset(0)
  const kokoroDownloadProgress = refManualReset<import('../../libs/inference/kokoro-download-progress').KokoroDownloadProgressSnapshot | null>(() => null)
  return { availableVoices, voiceCatalogIdentities, resetGeneration, kokoroDownloadProgress }
}, { synced: { state: true } })

export const useSpeechStore = defineStore('speech', () => {
  const pinia = getActivePinia()
  const runtime = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  const catalog = useSpeechCatalog()
  const { availableVoices, voiceCatalogIdentities, resetGeneration, kokoroDownloadProgress } = storeToRefs(catalog)
  registerKokoroDownloadProgressSetter((update) => {
    kokoroDownloadProgress.value = update
  })
  const catalogRequests = useSpeechCatalogRequests()
  const { status: voiceCatalogStatus } = storeToRefs(catalogRequests)
  const providersStore = useProviderStore()
  const providerStore = useProviderConfigStore()
  const { allAudioSpeechProvidersMetadata } = storeToRefs(providersStore)
  const { locale } = useI18n()

  // Pinia synchronization owns live cross-window state. localStorage only
  // loads and saves durable values for this synchronized store.
  const persistenceOptions = { listenToStorageChanges: false }

  // State
  const activeSpeechProvider = useLocalStorageManualReset<string>('settings/speech/active-provider', 'speech-noop', persistenceOptions)
  const activeSpeechModel = useLocalStorageManualReset<string>('settings/speech/active-model', '', persistenceOptions)
  /** Last model picked for each speech provider. Browsing another provider tab must not erase local selections. */
  const modelBySpeechProvider = useLocalStorageManualReset<Record<string, string>>('settings/speech/model-by-provider', {}, persistenceOptions)
  /** Last voice picked for each speech provider. Browsing another provider tab must not auto-apply it. */
  const voiceBySpeechProvider = useLocalStorageManualReset<Record<string, string>>('settings/speech/voice-by-provider', {}, persistenceOptions)
  /**
   * After Clear downloads, Kokoro stays unselected until the user picks a size.
   * Without this flag, ensureCatalogSpeechModel and loadVoiceCatalog reseed a default and start another download.
   */
  const kokoroAwaitingSizeChoice = useLocalStorageManualReset<boolean>('settings/speech/kokoro-awaiting-size-choice', false, persistenceOptions)
  /**
   * Blocks silent Kokoro catalog reloads after cancel or clear until the user picks a size again.
   * Progress clearing used to wake retry watchers that restarted downloads in the background.
   */
  const kokoroCatalogLoadPaused = useLocalStorageManualReset<boolean>('settings/speech/kokoro-catalog-load-paused', false, persistenceOptions)
  const activeSpeechVoiceId = useLocalStorageManualReset<string>('settings/speech/voice', '', persistenceOptions)
  const activeSpeechVoice = refManualReset<VoiceInfo | undefined>(undefined)

  const pitch = useLocalStorageManualReset<number>('settings/speech/pitch', 0, persistenceOptions)
  const rate = useLocalStorageManualReset<number>('settings/speech/rate', 1, persistenceOptions)
  const ssmlEnabled = useLocalStorageManualReset<boolean>('settings/speech/ssml-enabled', false, persistenceOptions)

  const legacyAudioConsole = readLegacyAudioConsoleSettings()
  const defaultAudioConsole = createDefaultAudioConsoleSettings()
  const audioConsoleEffectPitch = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/pitch', legacyAudioConsole.effects?.pitch ?? defaultAudioConsole.effects.pitch, persistenceOptions)
  const audioConsoleEffectRate = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/rate', legacyAudioConsole.effects?.rate ?? defaultAudioConsole.effects.rate, persistenceOptions)
  const audioConsoleEffectVolume = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/volume', legacyAudioConsole.effects?.volume ?? defaultAudioConsole.effects.volume, persistenceOptions)
  const audioConsoleEffectHighpass = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/highpass', legacyAudioConsole.effects?.highpass ?? defaultAudioConsole.effects.highpass, persistenceOptions)
  const audioConsoleEffectEqBass = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/eq-bass', legacyAudioConsole.effects?.eqBass ?? defaultAudioConsole.effects.eqBass, persistenceOptions)
  const audioConsoleEffectEqMid = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/eq-mid', legacyAudioConsole.effects?.eqMid ?? defaultAudioConsole.effects.eqMid, persistenceOptions)
  const audioConsoleEffectEqTreble = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/eq-treble', legacyAudioConsole.effects?.eqTreble ?? defaultAudioConsole.effects.eqTreble, persistenceOptions)
  const audioConsoleEffectDeesser = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/deesser', legacyAudioConsole.effects?.deesser ?? defaultAudioConsole.effects.deesser, persistenceOptions)
  const audioConsoleEffectLimiter = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/limiter', legacyAudioConsole.effects?.limiter ?? defaultAudioConsole.effects.limiter, persistenceOptions)
  const audioConsoleEffectChorus = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/chorus', legacyAudioConsole.effects?.chorus ?? defaultAudioConsole.effects.chorus, persistenceOptions)
  const audioConsoleEffectGrit = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/grit', legacyAudioConsole.effects?.grit ?? defaultAudioConsole.effects.grit, persistenceOptions)
  const audioConsoleEffectGate = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/gate', legacyAudioConsole.effects?.gate ?? defaultAudioConsole.effects.gate, persistenceOptions)
  const audioConsoleEffectPitchTone = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/pitch-tone', legacyAudioConsole.effects?.pitchTone ?? defaultAudioConsole.effects.pitchTone, persistenceOptions)
  const audioConsoleEffectFormant = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/formant', legacyAudioConsole.effects?.formant ?? defaultAudioConsole.effects.formant, persistenceOptions)
  const audioConsoleEffectAsmr = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/asmr', legacyAudioConsole.effects?.asmr ?? defaultAudioConsole.effects.asmr, persistenceOptions)
  const audioConsoleEffectRadio = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/radio', legacyAudioConsole.effects?.radio ?? defaultAudioConsole.effects.radio, persistenceOptions)
  const audioConsoleEffectRobot = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/robot', legacyAudioConsole.effects?.robot ?? defaultAudioConsole.effects.robot, persistenceOptions)
  const audioConsoleEffectReverb = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/reverb', legacyAudioConsole.effects?.reverb ?? defaultAudioConsole.effects.reverb, persistenceOptions)
  const audioConsoleEffectSpatial = useLocalStorageManualReset<number>('settings/speech/audio-console/effects/spatial', legacyAudioConsole.effects?.spatial ?? defaultAudioConsole.effects.spatial, persistenceOptions)
  const audioConsoleUstEnabled = useLocalStorageManualReset<boolean>('settings/speech/audio-console/ust/enabled', legacyAudioConsole.ust?.enabled ?? defaultAudioConsole.ust.enabled, persistenceOptions)
  const audioConsoleUstMode = useLocalStorageManualReset<AudioConsoleUstSettings['mode']>('settings/speech/audio-console/ust/mode', legacyAudioConsole.ust?.mode ?? defaultAudioConsole.ust.mode, persistenceOptions)
  const audioConsoleUstCustomStripChars = useLocalStorageManualReset<string>('settings/speech/audio-console/ust/custom-strip-chars', legacyAudioConsole.ust?.customStripChars ?? defaultAudioConsole.ust.customStripChars, persistenceOptions)
  const audioConsoleUstStripEmojis = useLocalStorageManualReset<boolean>('settings/speech/audio-console/ust/strip-emojis', legacyAudioConsole.ust?.stripEmojis ?? defaultAudioConsole.ust.stripEmojis, persistenceOptions)
  const audioConsoleUstTildeReplacement = useLocalStorageManualReset<string>('settings/speech/audio-console/ust/tilde-replacement', legacyAudioConsole.ust?.tildeReplacement ?? defaultAudioConsole.ust.tildeReplacement, persistenceOptions)

  const audioConsole = computed<AudioConsoleSettings>(() => ({
    effects: {
      pitch: audioConsoleEffectPitch.value,
      rate: audioConsoleEffectRate.value,
      volume: audioConsoleEffectVolume.value,
      highpass: audioConsoleEffectHighpass.value,
      eqBass: audioConsoleEffectEqBass.value,
      eqMid: audioConsoleEffectEqMid.value,
      eqTreble: audioConsoleEffectEqTreble.value,
      deesser: audioConsoleEffectDeesser.value,
      limiter: audioConsoleEffectLimiter.value,
      chorus: audioConsoleEffectChorus.value,
      grit: audioConsoleEffectGrit.value,
      gate: audioConsoleEffectGate.value,
      pitchTone: audioConsoleEffectPitchTone.value,
      formant: audioConsoleEffectFormant.value,
      asmr: audioConsoleEffectAsmr.value,
      radio: audioConsoleEffectRadio.value,
      robot: audioConsoleEffectRobot.value,
      reverb: audioConsoleEffectReverb.value,
      spatial: audioConsoleEffectSpatial.value,
    },
    ust: {
      enabled: audioConsoleUstEnabled.value,
      mode: audioConsoleUstMode.value,
      customStripChars: audioConsoleUstCustomStripChars.value,
      stripEmojis: audioConsoleUstStripEmojis.value,
      tildeReplacement: audioConsoleUstTildeReplacement.value,
    },
  }))
  const playbackApplyAudioConsole = refManualReset(false)
  // Each provider owns its latest request status. Settings for the active
  // provider and background provider editors must not consume each other's IO.
  const isLoadingSpeechProviderVoices = computed(() => voiceCatalogStatus.value[activeSpeechProvider.value]?.loading ?? false)
  const speechProviderError = computed(() => voiceCatalogStatus.value[activeSpeechProvider.value]?.error ?? null)
  const modelSearchQuery = refManualReset<string>('')

  // Computed properties
  const availableSpeechProvidersMetadata = computed(() => allAudioSpeechProvidersMetadata.value)

  // Computed properties
  const supportsModelListing = computed(() => {
    return providersStore.supportsModelListing(activeSpeechProvider.value)
  })

  const providerModels = computed(() => {
    return providersStore.getModelsForProvider(activeSpeechProvider.value)
  })

  const isLoadingActiveProviderModels = computed(() => {
    return providersStore.isLoadingModels[activeSpeechProvider.value] || false
  })

  const activeProviderModelError = computed(() => {
    return providersStore.modelLoadError[activeSpeechProvider.value] || null
  })

  const filteredModels = computed(() => {
    if (!modelSearchQuery.value.trim()) {
      return providerModels.value
    }

    const query = modelSearchQuery.value.toLowerCase().trim()
    return providerModels.value.filter(model =>
      model.name.toLowerCase().includes(query)
      || model.id.toLowerCase().includes(query)
      || (model.description && model.description.toLowerCase().includes(query)),
    )
  })

  const supportsSSML = computed(() => {
    // Currently only ElevenLabs and some other providers support SSML
    // only part voices are support SSML in cosyvoice-v2 which is provided by alibaba
    if (activeSpeechProvider.value === 'alibaba-cloud-model-studio' && activeSpeechModel.value === 'cosyvoice-v2') {
      return true
    }
    return ['elevenlabs', 'microsoft-speech', 'azure-speech'].includes(activeSpeechProvider.value)
  })

  // Only leader loads own these counters. Older responses for a provider cannot
  // replace its newer catalog. Caller request status has separate local ownership.
  let voiceLoadSequence = 0
  const latestVoiceLoads = new Map<string, { sequence: number, model?: string }>()

  function isStaleVoiceCatalogLoad(provider: string, loadSequence: number, model?: string) {
    const latest = latestVoiceLoads.get(provider)
    if (!latest || latest.sequence !== loadSequence)
      return true
    if (resolveProviderDefinitionId(provider) === 'kokoro-local' && latest.model !== model)
      return true
    return false
  }

  function abortKokoroVoiceCatalogWork() {
    cancelKokoroModelLoad()
    cancelCatalogRequests()
    publishKokoroDownloadProgress(null)
  }

  let localRequestSequence = 0
  let disposed = false
  const localRequests = new Map<string, { sequence: number, model?: string }>()
  const cancelPending = new Set<() => void>()

  function kokoroVoiceLoadBlocked(provider: string, model?: string) {
    if (resolveProviderDefinitionId(provider) !== 'kokoro-local')
      return false
    // A catalog card click passes an explicit model and must start a fresh load after Clear downloads.
    if (model?.trim())
      return false
    return kokoroAwaitingSizeChoice.value || kokoroCatalogLoadPaused.value
  }

  /** Ends the post-clear idle state when the user picks a quantization size on the settings page. */
  function resumeKokoroBrowseAfterClear(model: string) {
    if (!model.trim())
      return
    kokoroAwaitingSizeChoice.value = false
    kokoroCatalogLoadPaused.value = false
  }

  function kokoroRuntimeTtsBlocked(provider: string) {
    return resolveProviderDefinitionId(provider) === 'kokoro-local'
      && (kokoroAwaitingSizeChoice.value || kokoroCatalogLoadPaused.value)
  }

  /** Captures configuration and tracks this renderer's cancelable RPC wait. */
  async function loadVoicesForProvider(provider: string, model?: string): Promise<VoiceInfo[]> {
    if (!provider || disposed)
      return []
    if (kokoroVoiceLoadBlocked(provider, model))
      return []
    const sequence = ++localRequestSequence
    localRequests.set(provider, { sequence, model })
    const requestedModel = model?.trim() || undefined
    voiceCatalogStatus.value = {
      ...voiceCatalogStatus.value,
      [provider]: { loading: true, error: null, model: requestedModel },
    }
    let cancel!: () => void
    const interrupted = new Promise<VoiceInfo[]>((resolve) => {
      cancel = () => resolve([])
    })
    cancelPending.add(cancel)
    let errorMessage: string | null = null
    try {
      const configuration = providersStore.getVoiceCatalogConfiguration(provider)
      return await Promise.race([
        useSpeechStore(pinia).loadVoiceCatalog(provider, model, configuration, resetGeneration.value),
        interrupted,
      ])
    }
    catch (error) {
      if (localRequests.get(provider)?.sequence === sequence) {
        errorMessage = collectChatProviderErrorDetail(error, errorMessageFrom(error) ?? 'Unknown error')
        console.error('Failed to load speech voice catalog:', errorMessage)
      }
      return []
    }
    finally {
      cancelPending.delete(cancel)
      if (localRequests.get(provider)?.sequence === sequence) {
        localRequests.delete(provider)
        voiceCatalogStatus.value = { ...voiceCatalogStatus.value, [provider]: { loading: false, error: errorMessage } }
      }
    }
  }

  /** Releases local waiters and invalidates results owned by the outgoing leader. */
  function cancelCatalogRequests() {
    localRequests.clear()
    latestVoiceLoads.clear()
    for (const cancel of cancelPending)
      cancel()
    cancelPending.clear()
    voiceCatalogStatus.value = {}
  }

  // Reset snapshots release local RPC waits in every renderer, including
  // windows that did not initiate the reset. This watcher writes no shared state.
  watch(resetGeneration, cancelCatalogRequests, { flush: 'sync' })

  let observedLeader = runtime?.getLeaderId()
  const stopCoordination = runtime?.onCoordinationChange(({ leaderId }) => {
    // Participant heartbeats do not change request ownership. Wait for an
    // elected replacement before restarting; a gap in election is not a leader.
    if (!leaderId || leaderId === observedLeader)
      return
    if (!observedLeader) {
      // Initial election routes the startup watchers' pending calls normally.
      observedLeader = leaderId
      return
    }
    observedLeader = leaderId
    const reloads = new Map(Array.from(localRequests, ([provider, request]) => [provider, request.model]))
    // The current selection takes precedence over an interrupted preview model.
    if (activeSpeechProvider.value)
      reloads.set(activeSpeechProvider.value, activeSpeechModel.value || undefined)
    cancelCatalogRequests()
    // Let the election callback finish before routing replacement RPCs.
    // Each renderer restarts its own active queries.
    void Promise.resolve().then(() => {
      if (disposed || observedLeader !== leaderId)
        return
      for (const [provider, model] of reloads)
        void loadVoicesForProvider(provider, model)
    })
  })
  onScopeDispose(() => {
    disposed = true
    stopCoordination?.()
    cancelCatalogRequests()
  })

  /** Stops an in-flight Kokoro download before a new browse size or user cancel. */
  async function prepareKokoroVoiceCatalogLoad() {
    abortKokoroVoiceCatalogWork()
  }

  async function cancelKokoroDownload() {
    abortKokoroVoiceCatalogWork()
    if (resolveProviderDefinitionId(activeSpeechProvider.value) !== 'kokoro-local')
      return
    kokoroCatalogLoadPaused.value = true
    if (!activeSpeechModel.value?.trim()) {
      kokoroAwaitingSizeChoice.value = true
      discardVoiceCatalog('kokoro-local')
    }
  }

  function resumeKokoroCatalogLoad() {
    kokoroCatalogLoadPaused.value = false
  }

  /**
   * Stops Kokoro work for one size and drops its voice catalog.
   * Keeps catalog load paused until the user presses Download again.
   * Clears the active runtime model when it matches so chat cannot keep that size alive.
   */
  async function clearKokoroBrowsingModelCache(model: string) {
    const trimmed = model.trim()
    if (!trimmed)
      return
    abortKokoroVoiceCatalogWork()
    kokoroCatalogLoadPaused.value = true
    discardVoiceCatalog('kokoro-local')

    const nextModels = { ...modelBySpeechProvider.value }
    if (nextModels['kokoro-local'] === trimmed)
      delete nextModels['kokoro-local']
    modelBySpeechProvider.value = nextModels

    if (activeSpeechProvider.value === 'kokoro-local' && activeSpeechModel.value === trimmed) {
      kokoroAwaitingSizeChoice.value = true
      activeSpeechModel.value = ''
      clearVoiceSelection()
      const config = providerStore.getProviderConfig('kokoro-local')
      if (config && typeof config.model === 'string')
        config.model = ''
    }
  }

  /**
   * Clears Kokoro size and voice selection after the user clears the model cache.
   * Leaves the catalog empty until the user picks a quantization size again.
   */
  async function clearKokoroLocalSelection() {
    await cancelKokoroDownload()
    kokoroAwaitingSizeChoice.value = true
    kokoroCatalogLoadPaused.value = true
    discardVoiceCatalog('kokoro-local')

    const nextModels = { ...modelBySpeechProvider.value }
    delete nextModels['kokoro-local']
    modelBySpeechProvider.value = nextModels

    const nextVoices = { ...voiceBySpeechProvider.value }
    delete nextVoices['kokoro-local']
    voiceBySpeechProvider.value = nextVoices

    const config = providerStore.getProviderConfig('kokoro-local')
    if (config && typeof config.model === 'string')
      config.model = ''

    if (activeSpeechProvider.value !== 'kokoro-local')
      return

    activeSpeechModel.value = ''
    clearVoiceSelection()
    catalog.$patch((state) => {
      state.resetGeneration++
    })
  }

  /** Executes a caller's immutable catalog request in the synchronization leader. */
  async function loadVoiceCatalog(provider: string, model: string | undefined, configuration: VoiceCatalogConfiguration, generation = resetGeneration.value): Promise<VoiceInfo[]> {
    // A queued caller request from before reset cannot start new leader work.
    if (!provider || disposed || generation !== resetGeneration.value) {
      return []
    }

    // Streaming provider visibility is server-driven and only confirmed after
    // the auth probe force-configures it. Keep the gate at the public loader so
    // pages cannot bypass it and issue `/voices/streaming` while unavailable.
    if (provider === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID && !providerStore.configuredProviders[provider]) {
      return []
    }

    if (provider === activeSpeechProvider.value) {
      ensureActiveSpeechModel()
      model ??= activeSpeechModel.value || undefined
    }

    const catalogConfiguration: VoiceCatalogConfiguration = {
      definitionId: configuration.definitionId,
      config: structuredClone(toRaw(configuration.config)),
    }
    if (resolveProviderDefinitionId(provider) === 'kokoro-local') {
      if (model) {
        kokoroAwaitingSizeChoice.value = false
        kokoroCatalogLoadPaused.value = false
      }
      else if (kokoroAwaitingSizeChoice.value || !model) {
        availableVoices.value = { ...availableVoices.value, [provider]: [] }
        return []
      }
    }
    if (model)
      catalogConfiguration.config.model = model

    if (provider === activeSpeechProvider.value && typeof catalogConfiguration.config.model === 'string' && catalogConfiguration.config.model) {
      if (!activeSpeechModel.value)
        activeSpeechModel.value = catalogConfiguration.config.model
      mirrorSpeechModelToProviderConfig(provider, catalogConfiguration.config.model)
    }

    const loadSequence = ++voiceLoadSequence
    latestVoiceLoads.set(provider, { sequence: loadSequence, model })
    if (voiceCatalogIdentities.value[provider]?.model !== model) {
      discardVoiceCatalog(provider)
    }
    const identity = await providersStore.getVoiceCatalogIdentity(model, catalogConfiguration)
    // Hashing yields. Reset, a newer request, or provider ownership changes
    // during that work must not clear or replace a newer catalog.
    if (isStaleVoiceCatalogLoad(provider, loadSequence, model) || identity.owner !== providersStore.voiceCatalogOwners[identity.definitionId])
      return []
    // Keep valid choices during a refresh. A model or configuration change
    // invalidates them before auto-pick can select from the previous catalog.
    if (!isEqual(voiceCatalogIdentities.value[provider], identity)) {
      discardVoiceCatalog(provider)
    }

    if (resolveProviderDefinitionId(provider) === 'kokoro-local' && model) {
      if (await isKokoroSpeechModelDownloaded(model))
        publishKokoroDownloadProgress(null)
    }

    let voices: VoiceInfo[] | undefined
    try {
      voices = await providersStore.listProviderVoices(provider, model, catalogConfiguration)
    }
    finally {
      if (resolveProviderDefinitionId(provider) === 'kokoro-local')
        publishKokoroDownloadProgress(null)
    }
    // Undefined is an expired session. A cleared sequence also rejects work
    // from an outgoing leader or a reset, even if its network response arrives.
    if (isStaleVoiceCatalogLoad(provider, loadSequence, model) || identity.owner !== providersStore.voiceCatalogOwners[identity.definitionId])
      return []
    if (voices === undefined) {
      // Session expiry also rejects persisted choices without a cached identity.
      if (!voiceCatalogIdentities.value[provider] && activeSpeechProvider.value === provider)
        clearVoiceSelection()
      discardVoiceCatalog(provider)
      return []
    }
    voiceCatalogIdentities.value = { ...voiceCatalogIdentities.value, [provider]: identity }
    availableVoices.value = { ...availableVoices.value, [provider]: voices }
    return plainSyncedValue(voices)
  }

  // Get voices for a specific provider
  function getVoicesForProvider(provider: string) {
    return availableVoices.value[provider] || []
  }

  function clearVoiceSelection() {
    activeSpeechVoiceId.value = ''
    activeSpeechVoice.value = undefined
  }

  /** Drops catalog metadata and its selected voice together; initial discovery preserves unverified persisted choices. */
  function discardVoiceCatalog(provider: string) {
    if (voiceCatalogIdentities.value[provider] && activeSpeechProvider.value === provider)
      clearVoiceSelection()
    delete voiceCatalogIdentities.value[provider]
    availableVoices.value = { ...availableVoices.value, [provider]: [] }
  }

  /** Rejects expired recommendations synchronously before any leader consumer can select them. */
  function discardExpiredVoiceCatalogs() {
    if (disposed)
      return
    for (const [provider, identity] of Object.entries(voiceCatalogIdentities.value)) {
      if (identity.owner === providersStore.voiceCatalogOwners[identity.definitionId])
        continue
      latestVoiceLoads.delete(provider)
      discardVoiceCatalog(provider)
    }
  }

  /** Routes provider ownership notifications to the leader's synchronous invalidation. */
  async function invalidateVoiceCatalogs() {
    discardExpiredVoiceCatalogs()
  }

  watch(() => providersStore.voiceCatalogOwners, async () => {
    // Remote provider snapshots can wake every renderer. Only the exposed
    // leader action may clear shared catalogs, and repeated calls are harmless.
    await Promise.resolve()
    if (disposed)
      return
    try {
      await useSpeechStore(pinia).invalidateVoiceCatalogs()
    }
    catch (error) {
      console.error('Failed to invalidate speech catalogs:', errorMessageFrom(error))
    }
  }, { immediate: true })

  // Streaming voices need `?model=`. Reseed default when selection is empty or stale.
  function ensureStreamingDefaultModel() {
    if (activeSpeechProvider.value !== OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
      return
    const streamingModels = providersStore.getModelsForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
    const hasValidSelection = !!activeSpeechModel.value && streamingModels.some(m => m.id === activeSpeechModel.value)
    if (hasValidSelection)
      return
    // Replace an empty/stale (non-streaming) selection with the server default.
    // When no default can be resolved yet (catalog not loaded), clear it to ''
    // so callers pass `undefined` (server returns the full streaming catalog)
    // rather than forwarding a stale non-streaming model id as `?model=`.
    const nextModel = providersStore.getDefaultModelForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID) ?? streamingModels[0]?.id ?? ''
    if (activeSpeechModel.value === nextModel)
      return
    activeSpeechModel.value = nextModel
    // The previously-selected voice belonged to the stale/empty model context,
    // so drop it; auto-pick re-picks a recommended voice for the new model.
    clearVoiceSelection()
  }

  // Single-model providers stay "unconfigured" until that lone id is selected.
  function ensureSingleOptionSpeechModel() {
    // An explicit model can be a valid custom endpoint name absent from discovery.
    if (activeSpeechModel.value)
      return
    const models = providersStore.getModelsForProvider(activeSpeechProvider.value)
    if (models.length !== 1)
      return

    const onlyModelId = models[0]?.id ?? ''
    if (!onlyModelId || activeSpeechModel.value === onlyModelId)
      return

    activeSpeechModel.value = onlyModelId
    mirrorSpeechModelToProviderConfig(activeSpeechProvider.value, onlyModelId)
  }

  function resolveProviderDefinitionId(providerId: string) {
    return providerStore.providers[providerId]?.definitionId ?? providerId
  }

  function defaultKokoroModelId() {
    const capabilities = getCachedWebGPUCapabilities()
    const supported = capabilities?.supported ?? (typeof navigator !== 'undefined' && Boolean(navigator.gpu))
    return getDefaultKokoroModel(supported, capabilities?.fp16Supported ?? false)
  }

  function mirrorSpeechModelToProviderConfig(providerId: string, model: string) {
    if (!model)
      return

    const definitionId = resolveProviderDefinitionId(providerId)
    const definition = getDefinedProvider(definitionId)
    if (definition?.requiresCredentials !== false || !definition.tasks.includes('text-to-speech'))
      return

    const config = providerStore.getProviderConfig(providerId)
    if (!config) {
      providerStore.ensureProvider(providerId, definitionId, { model })
      return
    }

    if (config.model !== model)
      config.model = model
  }

  function ensureCatalogSpeechModel() {
    const providerId = activeSpeechProvider.value
    if (!providerId
      || providerId === OFFICIAL_SPEECH_PROVIDER_ID
      || providerId === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      || providerId === 'speech-noop') {
      return
    }

    const definitionId = resolveProviderDefinitionId(providerId)
    if (definitionId === 'kokoro-local') {
      if (kokoroAwaitingSizeChoice.value)
        return
      const models = providersStore.getModelsForProvider(providerId)
      if (!models.length)
        return
      const configModel = typeof providerStore.getProviderConfig(providerId)?.model === 'string'
        ? providerStore.getProviderConfig(providerId)?.model as string
        : ''
      const hasValidSelection = !!activeSpeechModel.value && models.some(model => model.id === activeSpeechModel.value)
      if (hasValidSelection) {
        mirrorSpeechModelToProviderConfig(providerId, activeSpeechModel.value)
        return
      }
      const fromConfig = configModel && models.some(model => model.id === configModel) ? configModel : ''
      if (fromConfig && activeSpeechModel.value !== fromConfig) {
        activeSpeechModel.value = fromConfig
        mirrorSpeechModelToProviderConfig(providerId, fromConfig)
      }
      return
    }

    const definition = getDefinedProvider(definitionId)
    if (definition?.requiresCredentials !== false)
      return

    const models = providersStore.getModelsForProvider(providerId)
    if (!models.length)
      return

    const configModel = typeof providerStore.getProviderConfig(providerId)?.model === 'string'
      ? providerStore.getProviderConfig(providerId)?.model as string
      : ''

    const hasValidSelection = !!activeSpeechModel.value && models.some(model => model.id === activeSpeechModel.value)
    if (hasValidSelection) {
      mirrorSpeechModelToProviderConfig(providerId, activeSpeechModel.value)
      return
    }

    const defaultModel = providersStore.getDefaultModelForProvider(providerId)
    const fromConfig = configModel && models.some(model => model.id === configModel) ? configModel : ''
    const nextModel = fromConfig
      || (defaultModel && models.some(model => model.id === defaultModel) ? defaultModel : '')
      || models[0]?.id
      || ''

    if (!nextModel || activeSpeechModel.value === nextModel)
      return

    activeSpeechModel.value = nextModel
    mirrorSpeechModelToProviderConfig(providerId, nextModel)
    clearVoiceSelection()
  }

  /** Picks a Kokoro size for chat TTS when the user never chose one on the settings page. */
  function ensureKokoroRuntimeSpeechModel() {
    const providerId = activeSpeechProvider.value
    if (resolveProviderDefinitionId(providerId) !== 'kokoro-local')
      return
    if (activeSpeechModel.value?.trim() || kokoroAwaitingSizeChoice.value || kokoroCatalogLoadPaused.value)
      return

    const models = providersStore.getModelsForProvider(providerId)
    if (!models.length)
      return

    const configModel = typeof providerStore.getProviderConfig(providerId)?.model === 'string'
      ? providerStore.getProviderConfig(providerId)?.model as string
      : ''
    const defaultModel = providersStore.getDefaultModelForProvider(providerId)
    const fromConfig = configModel && models.some(model => model.id === configModel) ? configModel : ''
    const kokoroDefault = defaultKokoroModelId()
    const nextModel = fromConfig
      || (defaultModel && models.some(model => model.id === defaultModel) ? defaultModel : '')
      || (models.some(model => model.id === kokoroDefault) ? kokoroDefault : '')
      || models[0]?.id
      || ''

    if (!nextModel)
      return

    activeSpeechModel.value = nextModel
    mirrorSpeechModelToProviderConfig(providerId, nextModel)
  }

  function ensureActiveSpeechModel() {
    ensureStreamingDefaultModel()

    if (activeSpeechProvider.value !== OFFICIAL_SPEECH_PROVIDER_ID) {
      ensureCatalogSpeechModel()
      ensureSingleOptionSpeechModel()
      return
    }

    const models = providersStore.getModelsForProvider(OFFICIAL_SPEECH_PROVIDER_ID)
    if (!models.length)
      return

    const hasValidSelection = !!activeSpeechModel.value && models.some(m => m.id === activeSpeechModel.value)
    if (hasValidSelection)
      return

    const defaultModel = providersStore.getDefaultModelForProvider(OFFICIAL_SPEECH_PROVIDER_ID)
    activeSpeechModel.value = defaultModel && models.some(m => m.id === defaultModel)
      ? defaultModel
      : models[0]?.id ?? ''
    clearVoiceSelection()
  }

  function rememberModelForSpeechProvider(provider: string, model: string) {
    if (!provider || !model)
      return
    modelBySpeechProvider.value = {
      ...modelBySpeechProvider.value,
      [provider]: model,
    }
  }

  function lastModelForSpeechProvider(provider: string) {
    return modelBySpeechProvider.value[provider] ?? ''
  }

  function rememberVoiceForSpeechProvider(provider: string, voiceId: string) {
    if (!provider || !voiceId)
      return
    voiceBySpeechProvider.value = {
      ...voiceBySpeechProvider.value,
      [provider]: voiceId,
    }
  }

  function lastVoiceForSpeechProvider(provider: string) {
    return voiceBySpeechProvider.value[provider] ?? ''
  }

  /**
   * Updates the provider, model, and voice that chat, cards, and runtime use.
   * Speech provider tabs must not assign `activeSpeechProvider` alone.
   */
  async function commitSpeechSelection(provider: string, model: string, voiceId?: string) {
    const previousProvider = activeSpeechProvider.value
    const previousModel = activeSpeechModel.value
    const previousVoiceId = activeSpeechVoiceId.value
    if (previousProvider && previousModel && (previousProvider !== provider || previousModel !== model))
      rememberModelForSpeechProvider(previousProvider, previousModel)
    if (previousProvider && previousVoiceId && previousProvider !== provider)
      rememberVoiceForSpeechProvider(previousProvider, previousVoiceId)

    await selectProviderModel(provider, model, voiceId)

    if (provider && model)
      rememberModelForSpeechProvider(provider, model)
    if (provider && voiceId)
      rememberVoiceForSpeechProvider(provider, voiceId)

    const committedVoice = activeSpeechVoiceId.value || voiceId || ''
    if (provider && committedVoice)
      recordSpeechModelRecent(provider, activeSpeechModel.value || model, committedVoice)
  }

  /** Commits an explicit selection in the leader before watchers request its catalog. An omitted voice preserves an unchanged selection. */
  async function selectProviderModel(provider: string, model: string, voiceId?: string) {
    if (disposed)
      return
    const changed = activeSpeechProvider.value !== provider || activeSpeechModel.value !== model
    activeSpeechProvider.value = provider
    activeSpeechModel.value = model
    if (changed)
      clearVoiceSelection()
    else if (voiceId !== undefined && voiceId === activeSpeechVoiceId.value)
      return { provider: activeSpeechProvider.value, model: activeSpeechModel.value }
    ensureActiveSpeechModel()
    if (activeSpeechModel.value)
      mirrorSpeechModelToProviderConfig(provider, activeSpeechModel.value)
    // Discard the previous model before applying an explicit card voice. The
    // loader must not treat that new choice as a selection from the old catalog.
    if (voiceCatalogIdentities.value[provider]?.model !== (activeSpeechModel.value || undefined))
      discardVoiceCatalog(provider)
    if (voiceId !== undefined)
      activeSpeechVoiceId.value = voiceId
    // Watchers run after this synchronous state commit. They route discovery
    // through the exposed action without publishing a follower snapshot.
    return { provider: activeSpeechProvider.value, model: activeSpeechModel.value }
  }

  // Provider and model form the catalog identity, including changes made by cards.
  // Watch both here so loading does not depend on an open settings page. Credential policy
  // belongs to the provider boundary, so this module stays auth-agnostic.
  watch([activeSpeechProvider, activeSpeechModel], async ([newProvider, newModel], _, onCleanup) => {
    if (!newProvider)
      return
    if (kokoroVoiceLoadBlocked(newProvider, newModel || undefined))
      return
    let stale = false
    onCleanup(() => {
      stale = true
    })
    // Immediate watchers run before Pinia installs action wrappers. Wait for
    // setup, then use this store's Pinia instance, even if another app is active.
    await Promise.resolve()
    if (stale)
      return
    await useSpeechStore(pinia).loadVoicesForProvider(newProvider, newModel || undefined)
    // Don't reset voice settings when changing providers to allow for persistence
  }, {
    // REVIEW: should we always load voices on init? What will happen when network is not available?
    immediate: true,
  })

  const { models: inferenceModels } = useInferenceStatus()

  let kokoroVoiceCatalogRetryModel = ''
  let kokoroVoiceCatalogRetryCount = 0
  let kokoroVoiceCatalogRetryAt = 0
  const KOKORO_VOICE_CATALOG_MAX_RETRIES = 2
  const KOKORO_VOICE_CATALOG_RETRY_COOLDOWN_MS = 5000

  watch(activeSpeechModel, (model) => {
    if (activeSpeechProvider.value !== 'kokoro-local')
      return
    if (model !== kokoroVoiceCatalogRetryModel) {
      kokoroVoiceCatalogRetryModel = model ?? ''
      kokoroVoiceCatalogRetryCount = 0
      kokoroVoiceCatalogRetryAt = 0
    }
  })

  async function retryKokoroVoiceCatalogIfEmpty() {
    if (disposed || activeSpeechProvider.value !== 'kokoro-local')
      return
    if (kokoroAwaitingSizeChoice.value || kokoroCatalogLoadPaused.value)
      return
    const model = activeSpeechModel.value
    if (!model || voiceCatalogStatus.value['kokoro-local']?.loading)
      return
    if ((availableVoices.value['kokoro-local'] ?? []).length > 0)
      return

    const statusId = kokoroInferenceStatusIdForSpeechModel(model)
    const status = statusId
      ? inferenceModels.value.find(entry => entry.modelId === statusId)
      : undefined
    if (status?.state === 'error')
      return

    if (kokoroVoiceCatalogRetryCount >= KOKORO_VOICE_CATALOG_MAX_RETRIES)
      return

    const now = Date.now()
    if (now - kokoroVoiceCatalogRetryAt < KOKORO_VOICE_CATALOG_RETRY_COOLDOWN_MS)
      return

    kokoroVoiceCatalogRetryModel = model
    kokoroVoiceCatalogRetryCount += 1
    kokoroVoiceCatalogRetryAt = now
    await loadVoicesForProvider('kokoro-local', model)
  }

  watch(
    () => {
      if (activeSpeechProvider.value !== 'kokoro-local')
        return undefined
      const model = activeSpeechModel.value
      if (!model)
        return undefined
      const statusId = kokoroInferenceStatusIdForSpeechModel(model)
      if (!statusId)
        return undefined
      return inferenceModels.value.find(entry => entry.modelId === statusId)?.state
    },
    (state, previous) => {
      if (state === 'ready' && previous !== 'ready')
        void retryKokoroVoiceCatalogIfEmpty()
    },
  )

  watch(kokoroDownloadProgress, (current, previous) => {
    if (previous && !current)
      void retryKokoroVoiceCatalogIfEmpty()
  })

  if (!activeSpeechProvider.value) {
    activeSpeechProvider.value = 'speech-noop'
  }

  // Snapshots may wake every renderer. Only the leader may apply the selection
  // and its derived voice object; the action is idempotent for repeated calls.
  watch([activeSpeechProvider, activeSpeechVoiceId, availableVoices], async () => {
    await Promise.resolve()
    try {
      await useSpeechStore(pinia).ensureActiveSpeechVoice()
    }
    catch (error) {
      console.error('Failed to route speech voice selection:', errorMessageFrom(error))
    }
  }, { immediate: true, deep: true })

  /**
   * Loads catalog state before a voiced chat turn.
   * Opening the speech popover used to be the only path that did this early enough.
   */
  async function prepareSpeechForChatTurn() {
    const provider = activeSpeechProvider.value
    if (!provider || provider === 'speech-noop' || provider === VIRTUAL_AUDIO_STUDIO_PROVIDER_ID)
      return
    if (kokoroRuntimeTtsBlocked(provider))
      return

    ensureActiveSpeechModel()
    ensureKokoroRuntimeSpeechModel()
    const model = activeSpeechModel.value
    if (model)
      await loadVoicesForProvider(provider, model)
    await ensureActiveSpeechVoice()
  }

  /** Applies official recommendations and the matching voice object in the leader. */
  async function ensureActiveSpeechVoice() {
    if (disposed)
      return
    // A selection watcher can run before the ownership watcher reaches its RPC.
    // Reject expired recommendations at their consumer as well as on notification.
    discardExpiredVoiceCatalogs()
    const selected = pickOfficialSpeechVoice({
      activeSpeechProvider: activeSpeechProvider.value,
      activeSpeechVoiceId: activeSpeechVoiceId.value,
      availableVoices: availableVoices.value,
      uiLocale: locale.value,
    })
    if (selected)
      activeSpeechVoiceId.value = selected
    const voiceId = activeSpeechVoiceId.value
    const voices = availableVoices.value
    if (!voiceId)
      return

    let nextVoice: VoiceInfo | undefined
    if (activeSpeechProvider.value === 'openai-compatible-audio-speech') {
      nextVoice = {
        id: voiceId,
        name: voiceId,
        description: voiceId,
        previewURL: '',
        languages: [{ code: 'en', title: 'English' }],
        provider: activeSpeechProvider.value,
        gender: 'neutral',
      }
    }
    else {
      nextVoice = voices[activeSpeechProvider.value]?.find(voice => voice.id === voiceId)
    }

    if (!nextVoice || isEqual(activeSpeechVoice.value, nextVoice))
      return

    activeSpeechVoice.value = nextVoice
  }

  function transformTextForSpeech(text: string): string {
    let transformed = stripPromptTimePrefix(text)
    const ust = {
      enabled: audioConsoleUstEnabled.value,
      mode: audioConsoleUstMode.value,
      customStripChars: audioConsoleUstCustomStripChars.value,
      stripEmojis: audioConsoleUstStripEmojis.value,
      tildeReplacement: audioConsoleUstTildeReplacement.value,
    }
    if (!ust.enabled)
      return transformed

    const stripNarrVal = ust.mode === 'mute' || ust.mode === 'flatten'
    const stripCustomVal = ust.mode === 'custom'

    if (stripNarrVal) {
      if (ust.mode === 'flatten') {
        transformed = transformed.replace(/[*[\]()<>\\]/g, '')
      }
      else {
        transformed = transformed.replace(/\*.*?\*|\[.*?\]|\(.*?\)|<.*?>/g, '')
        transformed = transformed.replace(/[*[\]()<>\\]/g, '')
      }
    }

    if (stripCustomVal && ust.customStripChars) {
      const escapedChars = ust.customStripChars.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (escapedChars) {
        const regex = new RegExp(`[${escapedChars}]`, 'g')
        transformed = transformed.replace(regex, '')
      }
    }

    if (ust.stripEmojis) {
      transformed = transformed.replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '')
      transformed = transformed.replace(/\u200D/g, '')
    }

    const replacement = ust.tildeReplacement.trim()
    transformed = replacement
      ? transformed.replace(/~/g, ` ${replacement} `)
      : transformed.replace(/~/g, '')

    return transformed.replace(/\s+/g, ' ').trim()
  }

  function beginPlaybackAudioConsole() {
    playbackApplyAudioConsole.value = true
  }

  function clearPlaybackAudioConsole() {
    playbackApplyAudioConsole.reset()
  }

  /**
   * Generate speech using the specified provider and settings
   *
   * @param provider The speech provider instance
   * @param model The model to use
   * @param input The text input to convert to speech
   * @param voice The voice ID to use
   * @param providerConfig Additional provider configuration
   * @returns ArrayBuffer containing the audio data
   */
  async function speech(
    provider: SpeechProviderWithExtraOptions<string, any>,
    model: string,
    input: string,
    voice: string,
    providerConfig: Record<string, any> = {},
    analytics: SpeechAnalytics = {
      trigger: 'manual',
      source: 'manual_preview',
      voice_type: resolveVoiceType(voice),
    },
  ): Promise<ArrayBuffer> {
    beginPlaybackAudioConsole()
    const transformedInput = transformTextForSpeech(input)
    if (!transformedInput.trim())
      return new ArrayBuffer(0)

    const requestProviderConfig = activeSpeechProvider.value === OFFICIAL_SPEECH_PROVIDER_ID
      || activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      ? withAiriTtsAnalytics(providerConfig, analytics)
      : providerConfig
    const response = await generateSpeech({
      ...provider.speech(model, requestProviderConfig),
      input: transformedInput,
      voice,
    })

    return response
  }

  function resolveSpeechSelectionForChat(selection: AiriExtension['modules']['speech']): AiriExtension['modules']['speech'] {
    const runtime = {
      provider: activeSpeechProvider.value,
      model: activeSpeechModel.value,
      voiceId: activeSpeechVoiceId.value,
    }
    const provider = runtime.provider && runtime.provider !== 'speech-noop' && runtime.provider !== VIRTUAL_AUDIO_STUDIO_PROVIDER_ID
      ? runtime.provider
      : selection.provider
    const providerConfig = providerStore.getProviderConfig(provider) ?? EMPTY_SPEECH_PROVIDER_CONFIG
    return resolveChatSpeechSelection(selection, runtime, providerConfig)
  }

  /** Captures one response's provider, voice, model, and settings before any asynchronous work. */
  function createOutput(turn: TurnRef, selection: AiriExtension['modules']['speech'], output: Pick<SpeechOutput, 'playback' | 'onPlaybackStart' | 'onPlaybackEnd' | 'onSpecial'>, audioContext: AudioContext): SpeechOutput {
    const resolved = resolveSpeechSelectionForChat(selection)
    const providerId = resolved.provider === VIRTUAL_AUDIO_STUDIO_PROVIDER_ID ? 'speech-noop' : resolved.provider
    const config = structuredClone(toRaw(providerStore.getProviderConfig(providerId) ?? {}))
    const model = resolved.model || (typeof config.model === 'string' ? config.model : '')
    const voiceId = resolved.voice_id
      || (typeof config.voiceId === 'string' ? config.voiceId : '')
      || (typeof config.voice === 'string' ? config.voice : '')
    if (model && config.model !== model)
      config.model = model
    if (voiceId && typeof config.voiceId === 'string' && !config.voiceId)
      config.voiceId = voiceId

    const selectedVoice = availableVoices.value[providerId]?.find(voice => voice.id === voiceId)
    const voice = selectedVoice ? structuredClone(toRaw(selectedVoice)) : undefined

    const useSSML = ssmlEnabled.value
    const canUseSSML = ['elevenlabs', 'microsoft-speech', 'azure-speech'].includes(providerId) || (providerId === 'alibaba-cloud-model-studio' && model === 'cosyvoice-v2')
    const pitchValue = pitch.value
    const voiceType = providerId === OFFICIAL_SPEECH_PROVIDER_ID || providerId === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      ? 'official_selected' as const
      : 'custom_configured' as const
    if (!resolved.provider || resolved.provider === 'speech-noop')
      return { ...output, synthesize: async () => null }
    if (getDefinedProvider(providerId)?.capabilities?.speech?.transport === 'bidirectional-ws') {
      const streamingModel = model.includes('/') ? model : providersStore.getDefaultModelForProvider(providerId)
      if (!streamingModel?.includes('/') || !voiceId)
        throw new Error('Streaming speech requires a model and voice')
      const resource = streamingModel.split('/', 2)[1]
      return { ...output, stream: async (text, signal) => streamSpeech({
        audioContext,
        model: streamingModel,
        voice: voiceId,
        turnId: turn.turnId,
        ttsVoiceType: voiceType,
        bufferEntireSession: resource.startsWith('seed-tts-2.0') || resource.startsWith('seed-icl-2.0'),
        extraBody: { api_resource_id: resource, audio: { sample_rate: 24000, bit_rate: 64000 } },
      }, text, signal) }
    }
    if (!model || !voiceId)
      throw new Error('Speech requires a model and voice')
    const provider = providersStore.getProviderInstance<SpeechProviderWithExtraOptions<string, Record<string, unknown>>>(providerId)
    // Gemini free TTS refuses overlapping segment requests. Test Voice sends one.
    const speechCapability = getDefinedProvider(resolveProviderDefinitionId(providerId))?.capabilities?.speech
    const ttsMaxConcurrent = speechCapability?.ttsMaxConcurrent
    const ttsChunk = speechCapability?.ttsChunk
    return { ...output, ttsMaxConcurrent, ttsChunk, synthesize: async (request, signal) => {
      signal.throwIfAborted()
      beginPlaybackAudioConsole()
      const client = await provider
      signal.throwIfAborted()
      const plainText = transformTextForSpeech(request.text)
      if (!plainText.trim())
        return new Blob([])
      const input = voice && useSSML && canUseSSML
        ? generateSSML(plainText, voice, { ...config, pitch: pitchValue })
        : plainText
      const settings = providerId === OFFICIAL_SPEECH_PROVIDER_ID
        ? { ...config, extraBody: { ...(config.extraBody as Record<string, unknown> | undefined), airi_analytics: { trigger: 'auto', source: 'chat_auto_tts', voice_type: voiceType, turn_id: turn.turnId } } }
        : config
      const audio = await generateSpeech({ ...client.speech(model, settings), input, voice: voiceId, abortSignal: signal })
      return new Blob([audio])
    } }
  }

  function withAiriTtsAnalytics(
    providerConfig: Record<string, any>,
    analytics: SpeechAnalytics,
  ): Record<string, any> {
    return {
      ...providerConfig,
      extraBody: {
        ...(providerConfig.extraBody as Record<string, unknown> | undefined),
        airi_analytics: analytics,
      },
    }
  }

  /**
   * Classifies the active speech voice before forwarding analytics to the server.
   */
  function resolveVoiceType(voiceId: string): 'official_selected' | 'custom_configured' {
    const catalogVoice = availableVoices.value[activeSpeechProvider.value]?.some(voice => voice.id === voiceId)
    return activeSpeechProvider.value === OFFICIAL_SPEECH_PROVIDER_ID && catalogVoice ? 'official_selected' : 'custom_configured'
  }

  function generateSSML(
    text: string,
    voice: VoiceInfo,
    providerConfig?: Record<string, unknown>,
  ): string {
    const pitch = providerConfig?.pitch
    const speed = providerConfig?.speed
    const volume = providerConfig?.volume

    const prosody = {
      pitch: typeof pitch === 'number'
        ? toSignedPercent(pitch)
        : undefined,
      rate: typeof speed === 'number'
        ? speed !== 1.0
          ? `${speed}`
          : '1'
        : undefined,
      volume: typeof volume === 'number'
        ? toSignedPercent(volume)
        : undefined,
    }

    const hasProsody = Object.values(prosody).some(value => value != null)

    const ssmlXast = x('speak', { 'version': '1.0', 'xmlns': 'http://www.w3.org/2001/10/synthesis', 'xml:lang': voice.languages[0]?.code || 'en-US' }, [
      x('voice', { name: voice.id, gender: voice.gender || 'neutral' }, [
        hasProsody
          ? x('prosody', {
              pitch: prosody.pitch,
              rate: prosody.rate,
              volume: prosody.volume,
            }, [
              text,
            ])
          : text,
      ]),
    ])

    return toXml(ssmlXast)
  }

  function resolveSpeechInput(options: SpeechInputOptions): SpeechInput {
    const providerConfig = { ...options.providerConfig }
    const canUseSSML = options.supportsSSML === true

    return {
      input: options.forceSSML === true && canUseSSML
        ? generateSSML(options.text, options.voice, providerConfig)
        : options.text,
      providerConfig,
    }
  }

  const configured = computed(() => {
    if (activeSpeechProvider.value === 'speech-noop')
      return false

    if (!activeSpeechProvider.value)
      return false

    let hasModel = !!activeSpeechModel.value
    let hasVoice = !!activeSpeechVoiceId.value

    // For OpenAI Compatible providers, check provider config as fallback
    if (activeSpeechProvider.value === 'openai-compatible-audio-speech') {
      const providerConfig = providerStore.getProviderConfig(activeSpeechProvider.value)
      hasModel ||= !!providerConfig?.model
      hasVoice ||= !!providerConfig?.voice
    }

    if (activeSpeechProvider.value === 'app-local-audio-speech') {
      hasModel = true
      hasVoice ||= !!activeSpeechVoiceId.value
    }

    return hasModel && hasVoice
  })

  /** Speech can run only when provider validation passed and model plus voice exist. */
  const speechReady = computed(() => {
    if (!configured.value)
      return false

    const providerId = activeSpeechProvider.value
    const definition = providersStore.findProviderDefinition(providerId)
    const stored = providerStore.providers[providerId]
    if (!stored)
      return false

    if (definition?.requiresCredentials === false)
      return stored.status === 'configured'

    if (stored.configuredBy === 'authentication')
      return stored.status === 'configured'

    return stored.status === 'configured'
  })

  /** Releases this caller's waits, then awaits the leader's shared reset. Transport failures propagate to the caller. */
  async function resetState() {
    cancelCatalogRequests()
    await useSpeechStore(pinia).resetSettings()
  }

  function resetAudioConsole() {
    audioConsoleEffectPitch.reset()
    audioConsoleEffectRate.reset()
    audioConsoleEffectVolume.reset()
    audioConsoleEffectHighpass.reset()
    audioConsoleEffectEqBass.reset()
    audioConsoleEffectEqMid.reset()
    audioConsoleEffectEqTreble.reset()
    audioConsoleEffectDeesser.reset()
    audioConsoleEffectLimiter.reset()
    audioConsoleEffectChorus.reset()
    audioConsoleEffectGrit.reset()
    audioConsoleEffectGate.reset()
    audioConsoleEffectPitchTone.reset()
    audioConsoleEffectFormant.reset()
    audioConsoleEffectAsmr.reset()
    audioConsoleEffectRadio.reset()
    audioConsoleEffectRobot.reset()
    audioConsoleEffectReverb.reset()
    audioConsoleEffectSpatial.reset()
    audioConsoleUstEnabled.reset()
    audioConsoleUstMode.reset()
    audioConsoleUstCustomStripChars.reset()
    audioConsoleUstStripEmojis.reset()
    audioConsoleUstTildeReplacement.reset()
    playbackApplyAudioConsole.reset()
  }

  /** Resets shared settings in the leader and rejects catalog results started before this reset. */
  async function resetSettings() {
    // Invalidate request ownership before the reset publishes new settings.
    cancelCatalogRequests()
    activeSpeechProvider.reset()
    activeSpeechModel.reset()
    kokoroAwaitingSizeChoice.reset()
    kokoroCatalogLoadPaused.reset()
    activeSpeechVoiceId.reset()
    activeSpeechVoice.reset()
    pitch.reset()
    rate.reset()
    ssmlEnabled.reset()
    resetAudioConsole()
    modelSearchQuery.reset()
    catalog.$patch((state) => {
      state.availableVoices = {}
      state.voiceCatalogIdentities = {}
      state.resetGeneration++
    })
  }

  return {
    // State
    configured,
    speechReady,
    activeSpeechProvider,
    kokoroAwaitingSizeChoice,
    kokoroCatalogLoadPaused,
    activeSpeechModel,
    activeSpeechVoice,
    activeSpeechVoiceId,
    pitch,
    rate,
    ssmlEnabled,
    audioConsole,
    audioConsoleEffectPitch,
    audioConsoleEffectRate,
    audioConsoleEffectVolume,
    audioConsoleEffectHighpass,
    audioConsoleEffectEqBass,
    audioConsoleEffectEqMid,
    audioConsoleEffectEqTreble,
    audioConsoleEffectDeesser,
    audioConsoleEffectLimiter,
    audioConsoleEffectChorus,
    audioConsoleEffectGrit,
    audioConsoleEffectGate,
    audioConsoleEffectPitchTone,
    audioConsoleEffectFormant,
    audioConsoleEffectAsmr,
    audioConsoleEffectRadio,
    audioConsoleEffectRobot,
    audioConsoleEffectReverb,
    audioConsoleEffectSpatial,
    audioConsoleUstEnabled,
    audioConsoleUstMode,
    audioConsoleUstCustomStripChars,
    audioConsoleUstStripEmojis,
    audioConsoleUstTildeReplacement,
    playbackApplyAudioConsole,
    voiceCatalogStatus: computed(() => voiceCatalogStatus.value),
    isLoadingSpeechProviderVoices,
    speechProviderError,
    availableVoices: computed(() => availableVoices.value),
    voiceCatalogIdentities: computed(() => voiceCatalogIdentities.value),
    kokoroDownloadProgress: computed(() => kokoroDownloadProgress.value),
    modelSearchQuery,

    // Computed
    availableSpeechProvidersMetadata,
    supportsSSML,
    supportsModelListing,
    providerModels,
    isLoadingActiveProviderModels,
    activeProviderModelError,
    filteredModels,

    // Actions
    speech,
    loadVoicesForProvider,
    loadVoiceCatalog,
    cancelCatalogRequests,
    cancelKokoroDownload,
    prepareKokoroVoiceCatalogLoad,
    resumeKokoroCatalogLoad,
    resumeKokoroBrowseAfterClear,
    clearKokoroBrowsingModelCache,
    clearKokoroLocalSelection,
    invalidateVoiceCatalogs,
    selectProviderModel,
    commitSpeechSelection,
    lastModelForSpeechProvider,
    rememberModelForSpeechProvider,
    lastVoiceForSpeechProvider,
    rememberVoiceForSpeechProvider,
    ensureActiveSpeechVoice,
    prepareSpeechForChatTurn,
    getVoicesForProvider,
    ensureStreamingDefaultModel,
    ensureActiveSpeechModel,
    ensureKokoroRuntimeSpeechModel,
    generateSSML,
    resolveSpeechInput,
    transformTextForSpeech,
    beginPlaybackAudioConsole,
    clearPlaybackAudioConsole,
    createOutput,
    resetState,
    resetSettings,
    resetAudioConsole,
  }
}, {
  synced: {
    actions: ['loadVoiceCatalog', 'invalidateVoiceCatalogs', 'selectProviderModel', 'commitSpeechSelection', 'ensureActiveSpeechVoice', 'resetSettings', 'cancelKokoroDownload', 'prepareKokoroVoiceCatalogLoad', 'clearKokoroBrowsingModelCache', 'clearKokoroLocalSelection'],
    state: true,
  },
})
