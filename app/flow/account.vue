<template>
  <div class="momoAccountPanel">
    <section class="profile" aria-label="MoMo 账号">
      <img :src="logoUrl" alt="" width="44" height="44" />
      <div class="identity" aria-live="polite">
        <h3>{{ momoAccountName || "MoMo 账号" }}</h3>
        <p>
          <span class="status" :class="{ connected: momoAccountConnected }">{{ momoAccountStatus }}</span>
          <span v-if="momoAccountConnected && momoAccount?.username && momoAccount.username !== momoAccountName">{{ momoAccount.username }}</span>
        </p>
      </div>
      <el-button v-if="hasMoMoAccountBridge && momoAccount" type="primary" :plain="momoAccountConnected" @click="openMoMoAccount">
        {{ actionLabel }}
      </el-button>
    </section>
    <section v-if="momoAccountConnected" class="wallet" aria-label="钱包余额">
      <div class="amount">
        <h4><icon-wallet :size="18" aria-hidden="true" />MoMo 钱包余额</h4>
        <strong aria-live="polite">{{ momoAccount?.balance || "—" }}</strong>
      </div>
      <el-button text :icon="IconRefresh" :loading="momoAccountRefreshing" @click="refreshMoMoAccount">刷新</el-button>
    </section>
    <el-button v-else-if="hasMoMoAccountBridge && momoAccount?.state === 'unavailable'" :loading="momoAccountRefreshing" :icon="IconRefresh" @click="refreshMoMoAccount">重试</el-button>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import { IconRefresh } from "@tabler/icons-vue";
import { translate } from "@toonflow/i18n/vue";
import logoUrl from "@toonflow/assets/logo.ico";
import {
  hasMoMoAccountBridge, momoAccount, momoAccountConnected, momoAccountName, momoAccountRefreshing,
  momoAccountStatus, openMoMoAccount, refreshMoMoAccount,
} from "@/stores/momoAccount";

const props = defineProps<{ visible?: boolean }>();
const actionLabel = computed(() => {
  switch (momoAccount.value?.state) {
    case "signed-out": return translate("登录 MoMo");
    case "expired": return translate("重新登录");
    case "connected": return translate("管理 MoMo 账号");
    default: return translate("打开 MoMo 账号设置");
  }
});
watch(() => props.visible, visible => {
  if (visible) void refreshMoMoAccount();
}, { immediate: true });
</script>

<style lang="scss" scoped>
.momoAccountPanel {
  display: grid;
  justify-items: start;
  gap: 20px;
  overflow-wrap: anywhere;
  color: var(--el-text-color-primary);

  .profile, .wallet {
    box-sizing: border-box;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    width: 100%;
  }

  .profile {
    .identity {
      flex: 1 1 165px;
      min-width: 0;
      h3 { font-size: 16px; margin: 0 0 5px; }
      p {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        margin: 0;
        color: var(--el-text-color-secondary);
        font-size: 13px;
      }
      .connected { color: var(--el-color-success); }
    }
  }

  .wallet {
    padding: 18px;
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-light);
    .amount {
      flex: 1 1 140px;
      min-width: 0;
      h4 {
        display: flex;
        align-items: center;
        gap: 6px;
        margin: 0 0 8px;
        font-size: 14px;
        font-weight: 400;
        color: var(--el-text-color-regular);
      }
      strong { font-size: 24px; font-variant-numeric: tabular-nums; }
    }
  }
}
</style>
