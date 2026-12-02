import type { Ref } from 'vue'

import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { waitForLocalLlmServerReady } from '@proj-airi/stage-shared'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useConsciousnessStore } from '@proj-airi/stage-ui/stores/modules/consciousness'
import { useConsciousnessSettingsStore } from '@proj-airi/stage-ui/stores/modules/consciousness-settings'
import { useOnboardingStore } from '@proj-airi/stage-ui/stores/onboarding'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { storeToRefs } from 'pinia'
import { watch } from 'vue'

import { electronLocalLlmGetDownloadedModels, electronLocalLlmGetStatus, electronLocalLlmStartServer, electronShowChatWindow } from '../../shared/eventa'

/** How long auto-start waits for llama-server to accept /v1/models after spawn. */
const LOCAL_LLM_AUTO_START_READY_TIMEOUT_MS = 120_000

/**
 * LOGIC 2 §A.4 OTHER: open chat on cold start (when onboarding is done) and
 * start the local LLM server when that provider stayed active from the last session.
 *
 * Provider and model can hydrate after the stage is ready (synced Pinia, first
 * install apply). Chat opens once. Local LLM start retries when selection becomes ready.
 *
 * After local onboarding, the chosen GGUF is saved on the default character
 * profile. The live chat selection can still be empty on the next cold start.
 * Fall back to that saved first-install choice so the server still starts.
 */
export function useLogic2SectionAOtherStartup(stageReady: Ref<boolean>) {
  const onboardingStore = useOnboardingStore()
  const consciousnessStore = useConsciousnessStore()
  const consciousnessSettingsStore = useConsciousnessSettingsStore()
  const airiCardStore = useAiriCardStore()
  const providersStore = useProviderStore()
  const { activeProvider, activeModel } = storeToRefs(consciousnessStore)
  const { ready: cardReady } = storeToRefs(airiCardStore)
  const showChatWindow = useElectronEventaInvoke(electronShowChatWindow)
  const getDownloadedLocalLlmModels = useElectronEventaInvoke(electronLocalLlmGetDownloadedModels)
  const getLocalLlmStatus = useElectronEventaInvoke(electronLocalLlmGetStatus)
  const startLocalLlmServer = useElectronEventaInvoke(electronLocalLlmStartServer)

  let chatOpened = false
  let localLlmStartInFlight: string | undefined
  let localLlmStartedForModel: string | undefined

  function resolveChatSelection(): { provider: string, model: string } {
    if (activeProvider.value === 'local-llm' && activeModel.value)
      return { provider: activeProvider.value, model: activeModel.value }

    const cardModules = airiCardStore.activeCard?.extensions?.airi?.modules?.consciousness
    if (cardModules?.provider === 'local-llm' && cardModules.model) {
      if (!activeProvider.value || !activeModel.value)
        consciousnessStore.commitChatSelection(cardModules.provider, cardModules.model)
      return { provider: cardModules.provider, model: cardModules.model }
    }

    return { provider: activeProvider.value, model: activeModel.value }
  }

  watch(
    () => [
      stageReady.value,
      onboardingStore.needsOnboarding,
      cardReady.value,
      activeProvider.value,
      activeModel.value,
      airiCardStore.activeCard?.extensions?.airi?.modules?.consciousness?.provider,
      airiCardStore.activeCard?.extensions?.airi?.modules?.consciousness?.model,
    ] as const,
    ([ready, needsOnboarding]) => {
      if (!ready || needsOnboarding)
        return
      const { provider, model } = resolveChatSelection()
      void ensureStartup(provider, model)
    },
    { immediate: true },
  )

  async function ensureStartup(provider: string, model: string) {
    if (!chatOpened) {
      chatOpened = true
      try {
        await showChatWindow()
      }
      catch (error) {
        chatOpened = false
        console.error('[Stage] Failed to open chat on startup.', error)
      }
    }

    if (provider === 'local-llm')
      await consciousnessSettingsStore.ensureCompactRequestsForOnDeviceProvider('local-llm')

    if (provider !== 'local-llm' || !model)
      return
    if (localLlmStartedForModel === model || localLlmStartInFlight === model)
      return

    localLlmStartInFlight = model
    try {
      const status = await getLocalLlmStatus()
      if (status?.state === 'running' && status.activeModel === model) {
        localLlmStartedForModel = model
        providersStore.forceProviderConfigured('local-llm')
        return
      }

      const downloaded = await getDownloadedLocalLlmModels()
      if (!Array.isArray(downloaded) || !downloaded.includes(model)) {
        console.warn(`[Stage] Local LLM model is not on disk yet: ${model}`)
        return
      }
      await startLocalLlmServer({ modelId: model })
      const ready = await waitForLocalLlmServerReady({ timeoutMs: LOCAL_LLM_AUTO_START_READY_TIMEOUT_MS })
      if (!ready) {
        console.warn('[Stage] Local LLM server did not become ready before the auto-start timeout.')
        return
      }
      providersStore.forceProviderConfigured('local-llm')
      await providersStore.validateProvider('local-llm', { force: true })
      localLlmStartedForModel = model
    }
    catch (error) {
      console.error('[Stage] Failed to auto-start local LLM server.', error)
    }
    finally {
      if (localLlmStartInFlight === model)
        localLlmStartInFlight = undefined
    }
  }
}
