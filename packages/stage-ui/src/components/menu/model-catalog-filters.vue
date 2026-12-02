<script setup lang="ts">
import type {
  ModelCatalogDeploymentFilter,
  ModelCatalogPricingFilter,
  ModelCatalogSortDirection,
  ModelCatalogSortKey,
} from '../../libs/model-catalog'

import { useLocalStorage } from '@vueuse/core'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import ProviderCatalogFilterGlossary from './provider-catalog-filter-glossary.vue'

import { PROVIDER_DEPLOYMENT_FILTER_OPTIONS } from '../../libs/providers/attributes'

const props = withDefaults(defineProps<{
  /** Show a control that hides the filter rows and glossary. */
  collapsible?: boolean
}>(), {
  collapsible: false,
})

const pricing = defineModel<ModelCatalogPricingFilter>('pricing', { required: true })
const deployment = defineModel<ModelCatalogDeploymentFilter>('deployment', { required: true })
const sortKey = defineModel<ModelCatalogSortKey>('sortKey', { required: true })
const sortDirection = defineModel<ModelCatalogSortDirection>('sortDirection', { required: true })

const { t } = useI18n()
const filtersHidden = useLocalStorage('settings/model-catalog/filters-hidden', false)

const pricingOptions = ['all', 'free', 'limited', 'paid'] as const satisfies readonly ModelCatalogPricingFilter[]
const deploymentOptions = ['all', ...PROVIDER_DEPLOYMENT_FILTER_OPTIONS] as const satisfies readonly ModelCatalogDeploymentFilter[]
const sortOptions = ['default', 'params', 'context', 'disk', 'quant', 'price'] as const satisfies readonly ModelCatalogSortKey[]

const sortDirectionMark = computed(() => sortDirection.value === 'asc' ? '↑' : '↓')
const showFilterBody = computed(() => !props.collapsible || !filtersHidden.value)

function selectSort(option: ModelCatalogSortKey) {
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
  <div :class="['min-w-0 w-full flex flex-col gap-1.5 overflow-hidden text-xs']">
    <div
      v-if="collapsible"
      :class="['flex', 'items-center', 'justify-end']"
    >
      <button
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
    </div>

    <div
      v-show="showFilterBody"
      :class="['min-w-0 w-full flex flex-col gap-1.5']"
    >
      <div :class="['flex flex-row flex-wrap items-center gap-2']">
        <div :class="['flex flex-row flex-wrap items-center gap-2']">
          <span :class="['text-neutral-400 font-medium dark:text-neutral-500']">
            {{ t('settings.pages.modules.consciousness.model_catalog.filters.pricing') }}
          </span>
          <div :class="['flex flex-row items-center gap-1 rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800']">
            <button
              v-for="opt in pricingOptions"
              :key="opt"
              type="button"
              :class="[
                'rounded-md px-2 py-0.5 transition-all',
                pricing === opt
                  ? 'bg-white font-semibold text-primary-600 shadow-sm dark:bg-neutral-700 dark:text-primary-400'
                  : 'text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300',
              ]"
              @click="pricing = opt"
            >
              {{ t(`settings.pages.providers.filters.${opt}`) }}
            </button>
          </div>
        </div>

        <div :class="['flex flex-row flex-wrap items-center gap-2']">
          <span :class="['text-neutral-400 font-medium dark:text-neutral-500']">
            {{ t('settings.pages.modules.consciousness.model_catalog.filters.deployment') }}
          </span>
          <div :class="['flex flex-row items-center gap-1 rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800']">
            <button
              v-for="opt in deploymentOptions"
              :key="opt"
              type="button"
              :class="[
                'rounded-md px-2 py-0.5 transition-all',
                deployment === opt
                  ? 'bg-white font-semibold text-primary-600 shadow-sm dark:bg-neutral-700 dark:text-primary-400'
                  : 'text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300',
              ]"
              @click="deployment = opt"
            >
              {{ t(`settings.pages.providers.filters.${opt}`) }}
            </button>
          </div>
        </div>
      </div>

      <div :class="['flex flex-row flex-wrap items-center gap-2']">
        <span :class="['text-neutral-400 font-medium dark:text-neutral-500']">
          {{ t('settings.pages.modules.consciousness.model_catalog.filters.sort') }}
        </span>
        <div :class="['flex flex-row flex-wrap items-center gap-1 rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800']">
          <button
            v-for="opt in sortOptions"
            :key="opt"
            type="button"
            :class="[
              'rounded-md px-2 py-0.5 transition-all',
              sortKey === opt
                ? 'bg-white font-semibold text-primary-600 shadow-sm dark:bg-neutral-700 dark:text-primary-400'
                : 'text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300',
            ]"
            @click="selectSort(opt)"
          >
            {{ t(`settings.pages.modules.consciousness.model_catalog.sort.${opt}`) }}
            <span
              v-if="sortKey === opt"
              :class="['ml-0.5']"
              aria-hidden="true"
            >{{ sortDirectionMark }}</span>
          </button>
        </div>
      </div>
      <div :class="['mt-3 pt-0.5']">
        <ProviderCatalogFilterGlossary />
      </div>
    </div>
  </div>
</template>
