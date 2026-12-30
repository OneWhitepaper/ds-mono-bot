<template>
  <div class="flowAbout">
    <img :src="logoUrl" width="44" height="44" alt="" />
    <div>
      <h3>MoMo Flow</h3>
      <p>随 MoMo 桌面端更新。</p>
      <p>基于 Toonflow-app v{{ version }} · © 2026 HBAI-Ltd · MIT License</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import logoUrl from "@toonflow/assets/logo.ico";
const version = import.meta.env.appVersion;
</script>

<style scoped lang="scss">
.flowAbout {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  h3 { margin: 0; font-size: 18px; }
  p { margin: 6px 0 0; color: var(--el-text-color-secondary); font-size: 13px; line-height: 1.6; }
}
</style>
