<script setup lang="ts">
withDefaults(defineProps<{ title?: string; description?: string; as?: string; elevated?: boolean }>(), { as: 'section', elevated: false });
</script>

<template>
  <component :is="as" class="surface-card" :class="{ 'surface-card-elevated': elevated }">
    <header v-if="title || $slots.header" class="surface-card-header">
      <slot name="header">
        <div><h2>{{ title }}</h2><p v-if="description" class="hint">{{ description }}</p></div>
      </slot>
      <slot name="actions" />
    </header>
    <div class="surface-card-content"><slot /></div>
    <footer v-if="$slots.footer" class="surface-card-footer"><slot name="footer" /></footer>
  </component>
</template>
