import { computed, ref, shallowRef } from "vue";
import { ElMessage } from "element-plus";
import { translate } from "@toonflow/i18n/vue";

type Account = {
  state: "connected" | "signed-out" | "expired" | "authorizing" | "unconfigured" | "unavailable";
  displayName?: string;
  username?: string;
  balance?: string;
};

type AccountBridge = {
  get(): Promise<Account>;
  refresh(): Promise<Account>;
  open(): Promise<boolean>;
  onChange(listener: (account: Account) => void): () => void;
};

const bridge = (window as Window & { momoFlowAccount?: AccountBridge }).momoFlowAccount;
export const hasMoMoAccountBridge = !!bridge;
export const momoAccount = shallowRef<Account>();
export const momoAccountRefreshing = ref(false);
export const momoAccountConnected = computed(() => momoAccount.value?.state === "connected");
export const momoAccountName = computed(() => momoAccountConnected.value
  ? momoAccount.value?.displayName || momoAccount.value?.username || "" : "");
export const momoAccountStatus = computed(() => {
  if (!bridge) return translate("请在 MoMo 桌面端管理账号");
  switch (momoAccount.value?.state) {
    case "connected": return translate("已登录");
    case "signed-out": return translate("未登录");
    case "expired": return translate("登录已过期，请重新登录");
    case "authorizing": return translate("等待浏览器授权");
    case "unconfigured": return translate("请先配置 MoMo 账号");
    case "unavailable": return translate("暂时无法连接 MoMo，请稍后重试");
    default: return translate("正在同步账号…");
  }
});

// A sign-out notification takes precedence over a pending read of the old profile.
let revision = 0;
async function readAccount(refresh: boolean) {
  if (!bridge || (refresh && momoAccountRefreshing.value)) return;
  const current = ++revision;
  if (refresh) momoAccountRefreshing.value = true;
  try {
    const next = refresh ? await bridge.refresh() : await bridge.get();
    if (current === revision) momoAccount.value = next;
  } catch {
    if (current === revision) momoAccount.value = { state: "unavailable" };
  } finally {
    if (refresh) momoAccountRefreshing.value = false;
  }
}

export function registerMoMoAccount() {
  const unsubscribe = bridge?.onChange(next => {
    revision++;
    momoAccount.value = next;
  });
  void readAccount(false);
  return () => {
    unsubscribe?.();
    revision++;
    momoAccount.value = undefined;
  };
}

export function refreshMoMoAccount() {
  return readAccount(true);
}

export async function openMoMoAccount() {
  try {
    if (await bridge?.open()) return;
  } catch { /* The desktop window may have closed. */ }
  ElMessage.error(translate("无法打开 MoMo 账号设置，请重试"));
}
