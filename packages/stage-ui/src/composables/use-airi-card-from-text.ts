import type { CardCompileComplexity, CompiledCharacterCard } from '../services/airi-card-from-text'

import { errorMessageFrom } from '@moeru/std'
import { storeToRefs } from 'pinia'
import { shallowRef } from 'vue'

import {
  AIRI_CARD_FROM_TEXT_MAX_INPUT,
  compiledCharacterCardToCardDraft,
  createCardCompilerConversation,
  DEFAULT_CARD_COMPILE_COMPLEXITY,
  parseCompiledCharacterCardFromModelText,
} from '../services/airi-card-from-text'
import { useLLM } from '../stores/ai/chat-llm/llm'
import { useConsciousnessStore } from '../stores/modules/consciousness'

function expectedReplyChars(complexity: CardCompileComplexity): number {
  if (complexity === 'simple')
    return 2_000
  if (complexity === 'complex')
    return 12_000
  return 6_000
}

function expectedDurationMs(complexity: CardCompileComplexity): number {
  if (complexity === 'simple')
    return 45_000
  if (complexity === 'complex')
    return 180_000
  return 90_000
}

function isAbortError(cause: unknown): boolean {
  if (cause instanceof DOMException && cause.name === 'AbortError')
    return true
  if (cause instanceof Error && cause.name === 'AbortError')
    return true
  const message = errorMessageFrom(cause)?.toLowerCase() ?? ''
  return message.includes('abort') || message.includes('cancel')
}

export function useAiriCardFromText() {
  const consciousnessStore = useConsciousnessStore()
  const llm = useLLM()
  const { activeProvider, activeModel, configured } = storeToRefs(consciousnessStore)

  const compiling = shallowRef(false)
  const progressPercent = shallowRef(0)
  const error = shallowRef<string | undefined>()
  const abortController = shallowRef<AbortController | undefined>()

  function cancelCompile() {
    abortController.value?.abort(new DOMException('Card compile cancelled', 'AbortError'))
  }

  function updateProgress(replyLength: number, startedAt: number, complexity: CardCompileComplexity) {
    const replyPct = Math.min(90, Math.round((replyLength / expectedReplyChars(complexity)) * 90))
    const timePct = Math.min(90, Math.round(((Date.now() - startedAt) / expectedDurationMs(complexity)) * 90))
    progressPercent.value = Math.max(1, replyPct, timePct)
  }

  async function compileFromText(
    sourceText: string,
    complexity: CardCompileComplexity = DEFAULT_CARD_COMPILE_COMPLEXITY,
  ): Promise<CompiledCharacterCard | undefined> {
    error.value = undefined
    const trimmed = sourceText.trim()
    if (trimmed.length < 50) {
      error.value = 'too_short'
      return undefined
    }
    if (trimmed.length > AIRI_CARD_FROM_TEXT_MAX_INPUT) {
      error.value = 'too_long'
      return undefined
    }
    if (!configured.value || !activeProvider.value || !activeModel.value) {
      error.value = 'no_consciousness'
      return undefined
    }

    cancelCompile()
    const controller = new AbortController()
    abortController.value = controller
    compiling.value = true
    progressPercent.value = 1
    const startedAt = Date.now()
    let reply = ''
    let replyLength = 0
    const progressTimer = window.setInterval(() => {
      if (!compiling.value || controller.signal.aborted)
        return
      updateProgress(replyLength, startedAt, complexity)
    }, 250)

    try {
      // Match chat reasoning rules. Forced `reasoning: disabled` returns 400 on
      // OpenRouter models where reasoning is mandatory.
      const provider = await consciousnessStore.getChatProviderInstance(activeProvider.value)
      const conversation = createCardCompilerConversation(trimmed, complexity)
      await llm.stream(activeModel.value, provider, conversation, {
        supportsTools: false,
        abortSignal: controller.signal,
        onStreamEvent: (event) => {
          if (event.type === 'text-delta') {
            reply += event.text
            replyLength = reply.length
            updateProgress(replyLength, startedAt, complexity)
          }
          if (event.type === 'finish')
            progressPercent.value = 100
        },
      })
      if (controller.signal.aborted)
        return undefined
      progressPercent.value = 100
      return parseCompiledCharacterCardFromModelText(reply)
    }
    catch (cause) {
      if (controller.signal.aborted || isAbortError(cause))
        return undefined
      error.value = errorMessageFrom(cause) ?? 'compile_failed'
      return undefined
    }
    finally {
      window.clearInterval(progressTimer)
      if (abortController.value === controller)
        abortController.value = undefined
      compiling.value = false
      progressPercent.value = 0
    }
  }

  function toCardDraft(compiled: CompiledCharacterCard) {
    return compiledCharacterCardToCardDraft(compiled)
  }

  return {
    compiling,
    progressPercent,
    error,
    activeProvider,
    activeModel,
    configured,
    compileFromText,
    cancelCompile,
    toCardDraft,
  }
}
