import './runtime/purpleGlass.css'
import { createApp } from 'vue'
import './style.css'
import './motion-buttons.css'
import './runtime/adminControlStyles.css'
import './runtime/slidingPill.css'
import { vSlidingPill } from './directives/slidingPill.js'
import router from './router/index.js'
import RootApp from './RootApp.vue'

const app = createApp(RootApp)
app.directive('sliding-pill', vSlidingPill)
app.use(router)
app.mount('#app')
