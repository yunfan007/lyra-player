/**
 * Lyra · main
 *
 * 渲染进程入口：创建 Vue 应用、安装 Pinia 与 Router、挂载全局样式。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import 'bootstrap/dist/css/bootstrap.min.css'
import 'bootstrap-icons/font/bootstrap-icons.css'
import './styles/app.scss'

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')
