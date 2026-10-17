import { createApp } from "vue";
import { createPinia } from "pinia";
import App from "./App.vue";
import { router } from "./app/router";
import { useSettingsStore } from "./app/stores/settings";
import { pluginManager } from "./modules/plugin/plugin-manager";
import "./styles/tokens.css";
import "./styles/global.css";

const app = createApp(App);

const pinia = createPinia();
app.use(pinia);

// 主题初始化（挂载前应用，避免闪烁）
const settings = useSettingsStore(pinia);
settings.applyTheme();

app.use(router);
app.mount("#app");

// 插件子系统：加载已安装插件并恢复启用状态（注册扩展点）
void pluginManager
  .init()
  .then(() => pluginManager.restoreEnabled())
  .catch((error) => console.warn("[lappland] 插件恢复失败：", error));
