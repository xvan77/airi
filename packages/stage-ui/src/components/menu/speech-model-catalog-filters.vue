<script setup lang="ts">
import type { SpeechCatalogSortDirection, SpeechCatalogSortKey } from '../../libs/speech-catalog'

import { useLocalStorage } from '@vueuse/core'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = withDefaults(defineProps<{
  disableClearDownloads?: boolean
  clearDownloadsModelName?: string
  showClearDownloads?: boolean
  /** Show a control that hides the sort filters. */
  collapsible?: boolean
}>(), {
  disableClearDownloads: false,
  clearDownloadsModelName: '',
  showClearDownloads: false,
  collapsible: false,
})
const emit = defineEmits<{
  clearDownloads: []
}>()
const sortKey = defineModel<SpeechCatalogSortKey>('sortKey', { required: true })
const sortDirection = defineModel<SpeechCatalogSortDirection>('sortDirection', { required: true })

const { t } = useI18n()
const filtersHidden = useLocalStorage('settings/model-catalog/filters-hidden', false)

const sortOptions = ['disk', 'quant', 'backend'] as const satisfies readonly SpeechCatalogSortKey[]

const sortDirectionMark = computed(() => sortDirection.value === 'asc' ? '↑' : '↓')
const showFilterBody = computed(() => !props.collapsible || !filtersHidden.value)

function selectSort(option: SpeechCatalogSortKey) {
  if (sortKey.value === option) {
    sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc'
  }
  else {
    sortKey.value = option
    sortDirection.value = 'asc'
  }
}

function toggleFiltersHidden() {
  filtersHidden.value = !filtersHidden.value
}
</script>

<template>
  <div :class="['flex flex-col gap-2 text-xs']">
    <div :class="['flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2']">
      <div
        v-show="showFilterBody"
        :class="['min-w-0 flex flex-row flex-wrap items-center gap-2']"
      >
        <span :class="['text-neutral-400 font-medium dark:text-neutral-500']">
          {{ t('settings.pages.modules.speech.model_catalog.filters.sort') }}
        </span>
        <div :class="['flex flex-row flex-wrap items-center gap-1']">
          <button
            v-for="opt in sortOptions"
            :key="opt"
            type="button"
            :class="[
              'rounded-md px-2 py-0.5 transition-all',
              sortKey === opt
                ? 'bg-primary-100 font-semibold text-primary-700 dark:bg-primary-900/40 dark:text-primary-300'
                : 'bg-neutral-100 text-neutral-500 hover:text-neutral-700 dark:bg-neutral-800 dark:hover:text-neutral-300',
            ]"
            @click="selectSort(opt)"
          >
            {{ t(`settings.pages.modules.speech.model_catalog.sort.${opt}`) }}
            <span
              v-if="sortKey === opt"
              :class="['ml-0.5']"
            >{{ sortDirectionMark }}</span>
          </button>
        </div>
      </div>
      <div :class="['ml-auto flex flex-row flex-wrap items-center gap-2']">
        <button
          v-if="collapsible"
          type="button"
          :class="[
            'inline-flex items-center gap-1',
            'rounded-md border px-2.5 py-1 font-medium',
            'border-primary-200 bg-primary-50 text-primary-700',
            'transition-colors hover:border-primary-300 hover:bg-primary-100',
            'dark:border-primary-800 dark:bg-primary-900/30 dark:text-primary-300',
            'dark:hover:border-primary-700 dark:hover:bg-primary-900/50',
          ]"
          @click="toggleFiltersHidden"
        >
          <div
            :class="[
              'text-sm',
              filtersHidden ? 'i-solar:eye-bold-duotone' : 'i-solar:eye-closed-bold-duotone',
            ]"
            aria-hidden="true"
          />
          {{
            filtersHidden
              ? t('settings.pages.modules.consciousness.model_catalog.filters_show')
              : t('settings.pages.modules.consciousness.model_catalog.filters_hide')
          }}
        </button>
        <button
          v-if="props.showClearDownloads"
          type="button"
          :class="[
            'shrink-0 rounded-md border px-2.5 py-0.5 font-medium transition-all',
            'border-amber-500/35 bg-amber-50 text-amber-800',
            'hover:border-amber-500/55 hover:bg-amber-100',
            'dark:border-amber-500/30 dark:bg-amber-900/25 dark:text-amber-200',
            'dark:hover:border-amber-400/45 dark:hover:bg-amber-900/40',
            'disabled:cursor-not-allowed disabled:opacity-50',
          ]"
          :disabled="props.disableClearDownloads || !props.clearDownloadsModelName"
          @click="emit('clearDownloads')"
        >
          {{
            props.clearDownloadsModelName
              ? t('settings.pages.modules.speech.model_catalog.clear_downloads_for', { model: props.clearDownloadsModelName })
              : t('settings.pages.modules.speech.model_catalog.clear_downloads')
          }}
        </button>
      </div>
    </div>
  </div>
</template>
