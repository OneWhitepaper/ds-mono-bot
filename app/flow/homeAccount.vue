<template>
  <div class="accountFooter" :class="{ collapsed }">
    <el-dropdown class="momoAccountMenu" trigger="click" placement="top-start" @command="handleCommand">
      <button class="accountTrigger" type="button" :title="accountLabel" :aria-label="accountLabel" aria-haspopup="menu">
        <icon-user-circle :size="22" aria-hidden="true" />
        <span class="accountDetails">
          <strong>{{ momoAccountName || "MoMo 账号" }}</strong>
          <span v-if="momoAccountConnected && momoAccount?.balance">余额 {{ momoAccount.balance }}</span>
          <span v-else>{{ momoAccountStatus }}</span>
        </span>
        <icon-chevron-up class="chevron" :size="15" aria-hidden="true" />
      </button>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item command="account" :icon="IconUserCircle">账号与余额</el-dropdown-item>
          <el-dropdown-item command="deviceLink" :icon="deviceHubEnabled || mobileConnection.mode === 'remote' ? IconDeviceDesktop : IconQrcode">
            {{ mobileConnectionLabel }}
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
    <button class="settingsButton" type="button" :aria-label="hasDesktopUpdate ? '设置，有新版本可用' : '设置'" title="设置" aria-haspopup="dialog" @click="emit('openSettings')">
      <el-badge isDot :hidden="!hasDesktopUpdate">
        <icon-settings :size="18" aria-hidden="true" />
      </el-badge>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { IconDeviceDesktop, IconQrcode, IconSettings, IconUserCircle } from "@tabler/icons-vue";
import { translate } from "@toonflow/i18n/vue";
import { deviceHubEnabled, mobileConnection, mobileConnectionLabel } from "@/lib/mobile";
import { hasDesktopUpdate } from "@/stores/desktopUpdate";
import { momoAccount, momoAccountConnected, momoAccountName, momoAccountStatus } from "@/stores/momoAccount";

defineProps<{ collapsed: boolean }>();
const emit = defineEmits<{ openAccount: []; openSettings: []; openDeviceLink: [] }>();
const accountLabel = computed(() => [momoAccountName.value || translate("MoMo 账号"), momoAccountStatus.value].join(" · "));

function handleCommand(command: string) {
  if (command === "account") emit("openAccount");
  if (command === "deviceLink") emit("openDeviceLink");
}
</script>

<style lang="scss" scoped>
@mixin compact {
  flex-direction: column;

  .accountTrigger {
    justify-content: center;
    padding: 0;
    .accountDetails, .chevron { display: none; }
  }
}

.accountFooter {
  display: flex;
  align-items: center;
  gap: 4px;

  .momoAccountMenu {
    flex: 1;
    width: 100%;
    min-width: 0;
  }

  .accountTrigger, .settingsButton {
    border: 0;
    border-radius: var(--ui-radius);
    background: transparent;
    color: var(--themeSidebarText, var(--el-text-color-regular));
    cursor: pointer;

    &:hover { background: var(--themeSidebarHover, var(--el-fill-color-light)); }
    &:focus-visible { outline: 2px solid var(--el-color-primary); }
  }

  .accountTrigger {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-width: 0;
    min-height: 44px;
    padding: 8px 10px;
    font: inherit;
    text-align: start;

    > svg { flex-shrink: 0; }

    .accountDetails {
      flex: 1;
      display: grid;
      gap: 3px;
      min-width: 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      strong, span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      strong { color: var(--themeSidebarText, var(--el-text-color-primary)); font-size: 14px; font-weight: 500; }
    }
  }

  .settingsButton {
    display: grid;
    flex: none;
    place-items: center;
    width: 36px;
    height: 36px;
    padding: 0;

    .el-badge { display: flex; }
  }

  &.collapsed { @include compact; }
  @container home (max-width: 900px) { @include compact; }
}
</style>
