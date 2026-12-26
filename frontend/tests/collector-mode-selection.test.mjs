import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {parse,compileScript} from 'vue/compiler-sfc'
import {createRenderer,h,ref} from 'vue'
import {adminApi} from '../src/config/factoryConfig.js'
import {adminSession} from '../src/runtime/adminSession.js'
import {normalizePagePermissions} from '../../shared/pagePermissions.mjs'
import {deferred,installBrowser,settle} from './helpers.mjs'
const url=new URL('../src/views/admin/components/CollectorRuntimePanel.vue',import.meta.url)
const {descriptor}=parse(await readFile(url,'utf8'))
let code=compileScript(descriptor,{id:'collector-mode-selection'}).content
for(const match of [...code.matchAll(/from\s+(['"])([^'"]+)\1/g)]) code=code.replace(match[0],`from ${JSON.stringify(match[2].startsWith('.')?new URL(match[2],url).href:import.meta.resolve(match[2]))}`)
const {default:Panel}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));Panel.render=()=>null
const status=mode=>({factoryId:'factory_a',configuredMode:mode,counts:{},process:{},factories:[]})
async function fixture(t,{mode='external',confirm=async()=>true}={}){
  const env=installBrowser(t),previous={...adminSession};Object.assign(adminSession,{authenticated:true,user:{id:'owner',role:'owner'},pagePermissions:normalizePagePermissions(undefined,{owner:true})});t.after(()=>Object.assign(adminSession,previous))
  env.browser.localStorage={getItem:()=> 'factory_a'}
  t.mock.method(adminApi,'getCollectorStatus',async()=>status(mode))
  const renderer=createRenderer({createElement:()=>({}),createText:()=>({}),createComment:()=>({}),setText(){},setElementText(){},parentNode:()=>null,nextSibling:()=>null,patchProp(){},insert(){},remove(){}})
  const instance=ref(null),app=renderer.createApp({render:()=>h(Panel,{ref:instance,confirm})});app.mount({});env.beforeRestore(()=>app.unmount());await settle()
  return instance.value.$.setupState
}
for(const mode of ['external','integrated_plc','simulation']) test(`new collector panel restores server-saved ${mode} without writing or guessing a default`,async t=>{
  const writes=t.mock.method(adminApi,'setCollectorMode',async()=>{throw Error('startup must not write')})
  const state=await fixture(t,{mode});assert.equal(state.source,mode);assert.equal(writes.mock.callCount(),0)
})
test('an old status response cannot roll back a just-saved source, and confirmation blocks competing switches',async t=>{
  const confirmation=deferred(),old=deferred(),state=await fixture(t,{confirm:()=>confirmation.promise})
  let reads=0,signal
  t.mock.method(adminApi,'getCollectorStatus',async currentSignal=>{if(++reads===1){signal=currentSignal;return old.promise}return status('simulation')})
  const save=t.mock.method(adminApi,'setCollectorMode',async body=>{assert.deepEqual(body,{mode:'simulation',expectedMode:'external'});return {success:true,mode:'simulation',runtimeApplied:true}})
  const previousRead=state.refresh();await settle();const switching=state.changeSource('simulation')
  assert.equal(state.busy,true);assert.equal(signal.aborted,true)
  await state.changeSource('integrated_plc');assert.equal(save.mock.callCount(),0)
  confirmation.resolve(true);await switching;assert.equal(state.source,'simulation')
  old.resolve(status('external'));await previousRead;assert.equal(state.source,'simulation');assert.equal(save.mock.callCount(),1)
})
test('cancelled or failed changes never become the next startup preference',async t=>{
  let accepted=false
  const state=await fixture(t,{confirm:async()=>accepted})
  const save=t.mock.method(adminApi,'setCollectorMode',async()=>({error:'保存失败'}))
  await state.changeSource('simulation');assert.equal(save.mock.callCount(),0);assert.equal(state.source,'external')
  accepted=true;await state.changeSource('simulation');assert.equal(state.source,'external');assert.equal(state.actionError,'保存失败');assert.equal(state.busy,false)
})
test('hides integrated_plc button until collector plugin is installed, and supports inline install/pause/cancel/uninstall with session handoff',async t=>{
  const template=descriptor.template.content
  const plcBtn=template.match(/<button[^>]*@click="changeSource\('integrated_plc'\)"[^>]*>/)?.[0]||''
  assert.ok(plcBtn,'integrated_plc button exists')
  assert.match(plcBtn,/v-if="data\?\.pluginInstalled !== false"/,'integrated_plc button stays hidden before collector plugin is installed')
  assert.doesNotMatch(template,/无需关闭大屏|接入当前大屏|启动采集服务/)
  assert.match(template,/role="progressbar"/)
  assert.match(template,/卸载采集插件/)
  const confirms=[],controls=[]
  let confirmAnswer=true,installBehavior=async()=>({accepted:true,operationId:'a'.repeat(32)})
  let uninstallBehavior=async()=>({accepted:true,operationId:'c'.repeat(32)})
  let statusQueue=[]
  const authRequests=[]
  const env=installBrowser(t),previous={...adminSession};Object.assign(adminSession,{authenticated:true,displayAuthenticated:true,user:{id:'owner',role:'owner'},pagePermissions:normalizePagePermissions(undefined,{owner:true})});t.after(()=>Object.assign(adminSession,previous))
  env.browser.localStorage={getItem:()=> 'factory_a'}
  env.browser.fetch=async(reqUrl,opts)=>{
    const pathName=new URL(String(reqUrl),'http://127.0.0.1:18081').pathname
    authRequests.push(pathName)
    if(pathName.endsWith('/handoff-ticket')) return {ok:true,status:200,json:async()=>({success:true,handoffToken:'eyJ0ZXN0IjoxfQ.'+'a'.repeat(64)})}
    if(pathName.endsWith('/handoff-exchange')){
      const body=JSON.parse(opts?.body||'{}')
      assert.ok(body.handoffToken,'handoff-exchange receives issued handoffToken')
      return {ok:true,status:200,json:async()=>({configured:true,authenticated:true,displayAuthenticated:true,csrfToken:'new-upstream-csrf',user:{id:'owner',role:'owner'},pagePermissions:normalizePagePermissions(undefined,{owner:true})})}
    }
    return {ok:true,status:200,json:async()=>({configured:true,authenticated:true,displayAuthenticated:true,csrfToken:'test-csrf',user:{id:'owner',role:'owner'},pagePermissions:normalizePagePermissions(undefined,{owner:true})})}
  }
  let installed=false,currentMode='external'
  t.mock.method(adminApi,'getCollectorStatus',async()=>({...status(currentMode),pluginInstalled:installed}))
  const save=t.mock.method(adminApi,'setCollectorMode',async body=>{currentMode=body.mode;return {success:true,mode:body.mode,runtimeApplied:true}})
  const renderer=createRenderer({createElement:()=>({}),createText:()=>({}),createComment:()=>({}),setText(){},setElementText(){},parentNode:()=>null,nextSibling:()=>null,patchProp(){},insert(){},remove(){}})
  const instance=ref(null),app=renderer.createApp({render:()=>h(Panel,{
    ref:instance,
    confirm:async(msg,opts)=>{confirms.push({msg,opts});return confirmAnswer},
    installCollectorPlugin:()=>installBehavior(),
    uninstallCollectorPlugin:()=>uninstallBehavior(),
    pollCollectorInstallStatus:async()=>statusQueue.shift()||{state:'completed',progress:100,stage:'采集插件安装完成'},
    controlCollectorInstall:async(cmd,id)=>{controls.push([cmd,id]);return {state:cmd==='pause'?'paused':'running',progress:18,stage:cmd,canPause:true,canCancel:true}}
  })})
  app.mount({});env.beforeRestore(()=>app.unmount());await settle()
  const state=instance.value.$.setupState

  // 1) Clicking integrated_plc when plugin is missing: NO modal popup, capsule moves to integrated_plc with red inline prompt.
  await state.changeSource('integrated_plc')
  assert.equal(confirms.length,0)
  assert.equal(save.mock.callCount(),0)
  assert.equal(state.displayedSource,'integrated_plc')
  assert.equal(state.source,'external')
  assert.match(state.actionError,/未安装采集插件/)

  // 2) Clicking back to external clears inline prompt without modal.
  await state.changeSource('external')
  assert.equal(confirms.length,0)
  assert.equal(state.displayedSource,'external')

  // 3) Starting install runs without modal popup, completes to 100%, refreshes pluginInstalled=true and auto-activates integrated_plc.
  await state.changeSource('integrated_plc')
  installed=true
  statusQueue=[{action:'install',state:'completed',progress:100,stage:'采集插件安装完成',code:null}]
  await state.startPluginInstallFlow()
  assert.equal(state.installProgress.state,'completed')
  assert.equal(state.installProgress.progress,100)
  assert.equal(state.data.pluginInstalled,true)
  assert.equal(save.mock.callCount(),1)
  assert.equal(state.source,'integrated_plc')
  assert.equal(adminSession.authenticated,true)
  assert.equal(authRequests.filter(p=>p.endsWith('/handoff-ticket')).length,1)
  assert.equal(authRequests.filter(p=>p.endsWith('/handoff-exchange')).length,1)

  // 4) Uninstalling asks confirmation, completes to 100%, hands off session back to display without re-login.
  installed=false;currentMode='external'
  statusQueue=[{action:'uninstall',state:'completed',progress:100,stage:'采集插件已卸载，现场数据已完整保留',code:null}]
  await state.startPluginUninstallFlow()
  assert.equal(confirms.length,1)
  assert.match(confirms[0].msg,/卸载采集插件.*保留/)
  assert.equal(state.installProgress.action,'uninstall')
  assert.equal(state.installProgress.state,'completed')
  assert.equal(state.data.pluginInstalled,false)
  assert.equal(adminSession.authenticated,true)
  assert.equal(authRequests.filter(p=>p.endsWith('/handoff-ticket')).length,2)
  assert.equal(authRequests.filter(p=>p.endsWith('/handoff-exchange')).length,2)
})
test('collector plugin install bridge supports start, uninstall, status and pause/resume/cancel with sanitized error codes',async()=>{
  const {createCollectorPluginInstallBridge,COLLECTOR_INSTALL_FAILURE_MESSAGES}=await import('../src/runtime/collectorPluginInstallBridge.js')
  const nonNative=createCollectorPluginInstallBridge()
  assert.equal(nonNative.native,false)
  await assert.rejects(nonNative.requestInstall(),err=>err.code==='NON_NATIVE_CLIENT'&&/大屏客户端/.test(err.message))
  const sent=[];let listener=null
  const bridge=createCollectorPluginInstallBridge({post:m=>sent.push(m),listen:fn=>{listener=fn},unlisten:()=>{listener=null}})
  const p1=bridge.requestInstall()
  assert.equal(sent[0].mode,'start')
  listener({data:{type:'collector_plugin_install_result',requestId:sent[0].requestId,success:false,code:'COLLECTOR_PACKAGE_NOT_FOUND',error:'secret path'}})
  await assert.rejects(p1,err=>err.code==='COLLECTOR_PACKAGE_NOT_FOUND'&&err.message===COLLECTOR_INSTALL_FAILURE_MESSAGES.COLLECTOR_PACKAGE_NOT_FOUND&&!/secret/.test(err.message))
  const opId='b'.repeat(32)
  const p2=bridge.requestUninstall()
  assert.equal(sent[1].mode,'uninstall')
  listener({data:{type:'collector_plugin_install_result',requestId:sent[1].requestId,success:true,accepted:true,operationId:opId}})
  assert.deepEqual(await p2,{success:true,accepted:true,operationId:opId})
  const p3=bridge.pauseInstall(opId)
  assert.equal(sent[2].mode,'pause')
  listener({data:{type:'collector_plugin_install_result',requestId:sent[2].requestId,success:true,action:'install',state:'paused',progress:18,stage:'已暂停',canPause:true,canCancel:true,code:null}})
  assert.equal((await p3).state,'paused')
  const p4=bridge.cancelInstall(opId)
  assert.equal(sent[3].mode,'cancel')
  listener({data:{type:'collector_plugin_install_result',requestId:sent[3].requestId,success:true,action:'install',state:'running',progress:18,stage:'正在取消',canPause:false,canCancel:false,code:null}})
  assert.equal((await p4).canCancel,false)
  bridge.dispose()
})
