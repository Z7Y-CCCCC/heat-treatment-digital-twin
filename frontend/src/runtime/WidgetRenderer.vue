<script setup>
import { computed, inject, nextTick, onUnmounted, ref, watch } from 'vue'
import HudMetricRing from './HudMetricRing.vue'
import { realtimeChartOption } from './realtimeChartPolicy.js'
import * as echarts from './dashboardEcharts.js'
import { playbackSelection,normalizePlayback,isDeviceBinding,devicePoint } from '../../../shared/widgetPlayback.mjs'
import { bindingForDevice } from '../../../shared/widgetBindingWorkflow.mjs'
import { parameterValue } from '../../../shared/dashboardParameters.mjs'
import {extendedChartOption, gaugeChartRange} from './dashboardCharts.js'
import { splitHudKpiValue } from './hudPresentation.js'
import { resolveHudText } from './hudTextConfig.js'
import { colorChannels, colorAtOpacity, effectiveWidgetBackground, widgetAppearanceVariables } from './widgetAppearance.js'
import { resolveWidgetViewStyle, widgetSurfacePresentation } from './widgetSurfaceSkin.js'
import { configureTrendAxes, appendTrendSample, compactTrendRows, trendWindowSeconds } from './trendChart.js'
import { createPointHistoryClient } from './pointHistoryClient.js'
import MapRegionList from './MapRegionList.vue'
import { tooltipBindingContext, tooltipPlaybackSelection, tooltipPathQuality, tooltipRuntimeValue, tooltipMetadataPath, mappedWidgetValue, deviceStatusText } from './tooltipContext.js'
import { WidgetPlaybackKey, WidgetClockKey, createWidgetPlaybackController } from './widgetPlayback.js'
import { effectiveMetricItems, metricValueSource, mapListTitle, resolveNavigationContent, resolveWidgetImageUrl, widgetStatSource, widgetChartSeriesSource, widgetChartSeriesPath } from './widgetContentConfig.js'

const HUD_FONT_TEXT = 'SF Pro Text, Inter Variable, Inter, Noto Sans SC Variable, Segoe UI, PingFang SC, Microsoft YaHei UI, sans-serif'
const HUD_FONT_NUMBER = 'SF Pro Display, Inter Variable, Inter, Segoe UI, Bahnschrift, sans-serif'

const props = defineProps({
  widget: { type: Object, default: () => ({ type: 'metrics', title: '' }) },
  metrics: { type: Object, default: () => ({}) },
  mapData: { type: Object, default: () => ({}) },
  events: { type: Array, default: () => [] },
  trendPoints: { type: Array, default: () => [] },
  deviceStatusMap: { type: Object, default: () => ({}) },
  deviceDataMap: { type: Object, default: () => ({}) },
  pointValues: { type: Object, default: () => ({}) },
  databaseValues: { type: Object, default: () => ({}) },
  businessData: { type: Object, default: () => ({}) },
  runtimeContext: { type: Object, default: () => ({}) },
  systemData: { type: Object, default: () => ({}) },
  parameters: { type:Object, default:()=>({}) },
  parameterDefinitions: { type:Array, default:()=>[] },
  interactive: { type:Boolean, default:true },
  playbackNow: {type:Number,default:undefined},
  deviceCatalog: {type:Array,default:null},
  selectedPart: { type: Object, default: () => ({}) },
  overlayMode: { type: Boolean, default: false },
  preview: { type: Boolean, default: false },
  nativeRealtime: { type: Boolean, default: false },
  dataReady: { type: Boolean, default: true },
  showContainerPlaceholder: { type: Boolean, default: false }
})

const emit = defineEmits(['action'])
// The surface reader and its renderers must select the same device, including
// while one card is held under the pointer. Standalone previews use a local clock.
const playbackController = inject(WidgetPlaybackKey, null) || createWidgetPlaybackController()
const sharedClock = inject(WidgetClockKey, null)
const initialClock = Date.now()
const clockNow = computed(() => props.playbackNow ?? sharedClock?.value ?? initialClock)
const pointerHovered = ref(false)
const chartRef = ref(null)
const localTrend = ref([])
const localHistories=new Map()
let chart = null
let lastChartSignature = ''
let chartResizeObserver = null
let widgetDisposed = false
const historyClient=createPointHistoryClient(typeof window!=='undefined' && window.fetch ? window.fetch.bind(window) : null)
const historyLoadError=ref('')
let historyLoadTimer=null,historyGeneration=0

function getByPath(source, path) {
  if (!path) return undefined
  return String(path).split('.').reduce((current, key) => current?.[key], source)
}

function objectValue(value, fallback = {}) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback
}

const type = computed(() => props.widget.type || props.widget.widget_type || 'text')
const content = computed(() => objectValue(props.widget.content, objectValue(props.widget.config, {})))
const navigationCopy = computed(() => resolveNavigationContent(props.widget, props.systemData))
const hudCopy = computed(() => resolveHudText(type.value, content.value))
const widgetStyle = computed(() => resolveWidgetViewStyle(objectValue(props.widget.style, objectValue(props.widget.config?.style, {})), props.runtimeContext.viewId))
const surfacePresentation = computed(() => widgetSurfacePresentation(widgetStyle.value, content.value.lineColor || '#a2a7ed'))
const bindingContext = computed(() => {
  const data = objectValue(props.widget.data, objectValue(props.widget.binding, {}))
  return tooltipBindingContext({ ...props.widget, data }, props.runtimeContext)
})
const baseDataBinding = computed(() => bindingContext.value.widget.data)
const dataBinding = computed(() => bindingForDevice(baseDataBinding.value,playback.value.device?.id || ''))
const pointReferenceBinding = computed(() => bindingContext.value.sourceWidget.data)
const conditions = computed(() => Array.isArray(props.widget.conditions) ? props.widget.conditions : (Array.isArray(props.widget.config?.conditions) ? props.widget.config.conditions : []))
const animation = computed(() => objectValue(props.widget.animation, objectValue(props.widget.config?.animation, { type: 'none' })))
const widgetEvents = computed(() => Array.isArray(props.widget.events) ? props.widget.events : (Array.isArray(props.widget.config?.events) ? props.widget.config.events : []))
const widgetTitle = computed(() => props.widget.title ?? content.value.title ?? '')
const overlayMode = computed(() => props.overlayMode === true)
const isHudModule = computed(() => ['hud_kpi_panel', 'hud_device_status', 'hud_alarm_panel', 'hud_chart_dock'].includes(type.value))
const usesHudChartAppearance = computed(() => isHudModule.value || !!surfacePresentation.value.skin)
const isTrend = computed(() => ['trend', 'hud_chart_dock'].includes(type.value))

const progressPercent = computed(() => {
  const target = numericValue(props.metrics.daily_target ?? props.metrics.dailyTarget)
  const output = numericValue(props.metrics.current_output ?? props.metrics.currentOutput)
  if (target === null || target <= 0 || output === null) return null
  return Math.max(0, Math.min(100, target ? (output / target) * 100 : 0)).toFixed(1)
})

const playbackCatalog=computed(()=>props.deviceCatalog ?? [...new Set([...Object.keys(props.deviceDataMap),String(baseDataBinding.value.deviceId || '')].filter(Boolean))].map(id=>({id,name:id})))
const playbackAnchor=computed(()=>props.runtimeContext.tooltipScope
  ? tooltipPlaybackSelection(baseDataBinding.value,props.runtimeContext,playbackCatalog.value)
  : playbackSelection(baseDataBinding.value,props.runtimeContext,playbackCatalog.value,0))
// A 100ms API scheduler tick need not invalidate every device snapshot.
const playbackTime=computed(()=>{
 if(playbackAnchor.value.mode!=='rotation' || playbackAnchor.value.total<=1 || props.preview && !props.interactive)return 0
 const interval=normalizePlayback(baseDataBinding.value).rotationIntervalMs
 const now=playbackController.timeFor(props.widget,clockNow.value)
 return Math.floor(now/interval)*interval
})
const localHistoryEnabled=computed(()=>isTrend.value && (dataBinding.value.mode==='plc' || dataBinding.value.pointId || dataBinding.value.point_id || dataBinding.value.mode==='runtime'))
const historyClock=computed(()=>{
 if(!localHistoryEnabled.value)return 0
 const interval=Math.max(1000,normalizePlayback(dataBinding.value).refreshMs)
 return Math.floor(clockNow.value/interval)*interval
})
const playback=computed(()=>playbackTime.value===0 ? playbackAnchor.value
  : playbackSelection(baseDataBinding.value,props.runtimeContext,playbackCatalog.value,playbackTime.value))
const scopedDeviceBinding=computed(()=>isDeviceBinding(dataBinding.value))
const bindingUnavailable=computed(()=>{
 const binding=baseDataBinding.value
 if(binding.bindingVersion!==2 || binding.deviceScope==='global' || binding.mode==='static' || props.runtimeContext.tooltipScope)return ''
 if(!playback.value.device){
  if(playback.value.mode==='current')return props.runtimeContext.deviceId ? '当前查看设备不存在或不可用' : '未选择当前查看设备'
  if(playback.value.mode==='fixed')return '指定设备不存在或不可用'
  return playback.value.total ? '轮播清单中的设备不存在或不可用' : '轮播清单没有设备与对应数据'
 }
 return dataBinding.value.bindingMissing ? `设备“${playback.value.device.name || playback.value.device.id}”未选择对应数据` : ''
})
const hoverCanPause=computed(()=>props.interactive && !props.runtimeContext.tooltipScope && scopedDeviceBinding.value && playback.value.mode==='rotation' && playback.value.total>1)
function setPlaybackHovered(hovered) {
 pointerHovered.value=hovered
 if(!props.runtimeContext.tooltipScope)playbackController.setHovered(props.widget,hovered && hoverCanPause.value,clockNow.value)
}
watch(hoverCanPause,allowed=>{if(!allowed && pointerHovered.value)setPlaybackHovered(false)},{flush:'sync'})
watch(()=>JSON.stringify([props.widget.id,dataBinding.value,props.interactive,props.preview,
 props.runtimeContext.factoryId,props.runtimeContext.viewId,props.runtimeContext.viewMode,
 props.runtimeContext.workshopId,props.runtimeContext.lineId,props.runtimeContext.deviceId,
 props.runtimeContext.partId,props.runtimeContext.inspectionStage,props.runtimeContext.tooltipScope]),(_next,previous)=>{
 if(previous && !props.runtimeContext.tooltipScope){playbackController.remove(JSON.parse(previous)[0]);pointerHovered.value=false}
},{flush:'sync'})
// PLC frames and part changes are already reactive. Never gate their display on
// the external-source refresh timer (rotation selection remains independent).
const sampledDevice=computed(()=>{
 const id=playback.value.device?.id || ''
 return {id,reading:props.deviceDataMap[id] || {},status:props.deviceStatusMap[id] || {},
   part:props.runtimeContext.tooltipScope ? props.runtimeContext.tooltipSelectedPart || props.selectedPart : props.selectedPart,point:devicePoint(pointReferenceBinding.value,id,props.pointValues)}
})
// A cached preview/HTTP result cannot override the identity selected for the
// current curve. Late records for the previous device are rejected below.
const activeDeviceName=computed(()=>playback.value.device?.name || databaseRecord.value?.deviceName || '')
const dataContext = computed(() => ({
  metrics: props.metrics,
  map: props.mapData,
  events: props.events,
  trendPoints: props.trendPoints,
  deviceStatusMap: props.deviceStatusMap,
  deviceDataMap: scopedDeviceBinding.value && sampledDevice.value.id ? { [sampledDevice.value.id]:sampledDevice.value.reading } : props.deviceDataMap,
  device:sampledDevice.value.reading,
  deviceInfo:{id:playback.value.device?.id,name:playback.value.device?.name,dataStatus:playback.value.device ? deviceStatusText(sampledDevice.value.status) : undefined,modelName:playback.value.device?.model_name || playback.value.device?.modelName || playback.value.device?.model_type,lineName:playback.value.device?.lineName,workshopName:playback.value.device?.workshopName,posY:playback.value.device?.pos_y},
  points: props.pointValues,
  context: props.runtimeContext,
  hover: props.runtimeContext.hover,
  parameters: props.parameters,
  selectedPart: scopedDeviceBinding.value ? sampledDevice.value.part : props.selectedPart,
  dataset: ['good','empty'].includes(databaseRecord.value?.quality)
    ? { ...(databaseRecord.value?.rows?.[0] || {}), ...(dataBinding.value.datasetField ? { [dataBinding.value.datasetField]: databaseRecord.value?.value } : {}) } : {}
}))

function getWidgetValue(path) {
  if (props.runtimeContext.tooltipScope && String(path || '').startsWith('hover.')) return tooltipRuntimeValue(props.runtimeContext, path)
  if (path === 'metrics.progress_percent') return progressPercent.value
  const partPoint=/^selectedPart\.points\.(\d+)\.value$/.exec(String(path || ''))
  if(partPoint){
    const part=dataContext.value.selectedPart,point=part?.points?.[Number(partPoint[1])]
    if(part?.id && props.runtimeContext.partId && String(part.id)!==String(props.runtimeContext.partId))return undefined
    if(point?.quality && point.quality!=='good')return undefined
  }
  const match=/^(deviceDataMap|deviceStatusMap)\.[^.]+\.(.*)$/.exec(String(path || ''))
  if (scopedDeviceBinding.value && /^(device\.|deviceDataMap\.|deviceStatusMap\.)/.test(String(path || '')) && ['bad','stale'].includes(sampledDevice.value.status?.quality)) return undefined
  if (match && scopedDeviceBinding.value) return getByPath(match[1]==='deviceDataMap'?sampledDevice.value.reading:sampledDevice.value.status,match[2])
  return getByPath(dataContext.value, path)
}

function metricDeviceId(binding) {
  if((baseDataBinding.value.deviceScope==='global' || baseDataBinding.value.mode==='static') && binding.deviceScope==='fixed'){
    const id=String(binding.deviceId || '')
    return playbackCatalog.value.some(device=>String(device.id)===id) ? id : ''
  }
  return playback.value.device?.id || ''
}
function metricRuntimeValue(source,id) {
  const path=source.path || source.source
  if(source.deviceScope==='global' || !id || id===sampledDevice.value.id)return getWidgetValue(path)
  const reading=props.deviceDataMap[id] || {},status=props.deviceStatusMap[id] || {},device=playbackCatalog.value.find(device=>String(device.id)===String(id))
  const match=/^(deviceDataMap|deviceStatusMap)\.[^.]+\.(.*)$/.exec(String(path || ''))
  if(/^(device\.|deviceDataMap\.|deviceStatusMap\.)/.test(path || '') && ['bad','stale'].includes(status.quality))return undefined
  if(match)return getByPath(match[1]==='deviceDataMap' ? reading : status,match[2])
  const part=String(props.runtimeContext.deviceId || '')===String(id) ? props.selectedPart : {}
  const pointPath=/^selectedPart\.points\.(\d+)\.value$/.exec(String(path || ''))
  if(pointPath && (part?.id && props.runtimeContext.partId && String(part.id)!==String(props.runtimeContext.partId) || part?.points?.[Number(pointPath[1])]?.quality && part.points[Number(pointPath[1])].quality!=='good'))return undefined
  return getByPath({...dataContext.value,device:reading,deviceDataMap:{[id]:reading},deviceStatusMap:{[id]:status},selectedPart:part,
    deviceInfo:{id:device?.id,name:device?.name,dataStatus:device ? deviceStatusText(status) : undefined,modelName:device?.model_name || device?.modelName || device?.model_type,lineName:device?.lineName,workshopName:device?.workshopName,posY:device?.pos_y}},path)
}
function boundMetric(binding,index) {
  const id=metricDeviceId(binding)
  const source=bindingForDevice(binding,id)
  if(source.bindingMissing || !id && isDeviceBinding(source))return undefined
  if(source.mode==='plc') {
    const point=devicePoint(binding,id,props.pointValues)
    return point?.quality==='good' ? point.value : undefined
  }
  if(source.mode==='runtime')return metricRuntimeValue(source,id)
  if(source.mode==='dataset'){
    const record=databaseRecord.value?.metrics?.[index]
    if(source.deviceScope!=='global' && (record?.deviceId !== undefined && String(record.deviceId || '')!==String(id)
      || binding.bindingVersion===2 && (!id || playback.value.mode==='rotation' && record?.deviceId===undefined)))return undefined
    return record?.quality==='good' ? record.value : undefined
  }
  return undefined
}

const pointRecord = computed(() => scopedDeviceBinding.value ? sampledDevice.value.point : props.pointValues[String(dataBinding.value.pointId || '')] || null)
const databaseRecord = computed(() => {
 const record=props.databaseValues[String(props.widget.id || '')] || null
 if(!record || !scopedDeviceBinding.value)return record
 const expected=String(playback.value.device?.id || '')
 if(record.deviceId!==undefined && String(record.deviceId || '')!==expected)return null
 // Untagged legacy records are usable for a single device, but ambiguous in a
 // carousel: never pair one device's label with another device's measurements.
 if(playback.value.mode==='rotation' && record.deviceId===undefined)return null
 return record
})
const displayUnit = computed(() => {
  const path = String(dataBinding.value.path || dataBinding.value.source || '')
  const hoverUnitPath = props.runtimeContext.tooltipScope && /^hover\.(part\.points\.\d+|device\.pointMap\.[^.]+\.[^.]+)\.value$/.test(path)
    ? path.replace(/\.value$/, '.unit') : ''
  return dataBinding.value.unit || getWidgetValue(dataBinding.value.unitPath || content.value.unitPath || hoverUnitPath)
    || (dataBinding.value.mode === 'plc' ? pointRecord.value?.unit : '')
    || (dataBinding.value.mode === 'dataset' ? databaseRecord.value?.unit : '') || ''
})
const businessSection = computed(() => dataBinding.value.businessSection || content.value.section || 'batches')
const businessSectionMeta = computed(() => dataBinding.value.mode==='dataset'
  ? {available:databaseRecord.value?.quality==='good',rows:databaseRecord.value?.quality==='good'?databaseRecord.value.rows || []:[],message:databaseRecord.value?.error || ''}
  : dataBinding.value.mode==='business'
  ? objectValue(databaseRecord.value?.businessSection,{available:false,rows:[]}) : objectValue(props.businessData?.sections?.[businessSection.value], {}))
const businessRows = computed(() => Array.isArray(businessSectionMeta.value.rows)
  ? businessSectionMeta.value.rows.slice(0, Math.max(1, Number(content.value.limit || 6)))
  : [])
const businessSectionLabel = computed(() => ({
  batches: '批次与工艺执行',
  compliance: '温度 / 碳势合规',
  oee: '设备运行统计',
  energy: '单批次能耗',
  maintenance: '维护记录'
}[businessSection.value] || '外部业务数据'))
const businessUnavailable = computed(() => businessSectionMeta.value.available === false)
const businessLoading = computed(() => ['dataset','business'].includes(dataBinding.value.mode) ? !databaseRecord.value : ['idle', 'loading'].includes(String(props.businessData?.status || 'idle')))

const dataDrivenWidget = computed(() => {
  if (isHudModule.value || ['metrics', 'trend', 'alarm_list', 'marquee', 'device_list', 'business_summary'].includes(type.value)) return true
  const binding = dataBinding.value
  return Boolean(binding.mode || binding.path || binding.source || binding.pointId || binding.point_id)
})
const dataPending = computed(() => {
  if (!overlayMode.value || !dataDrivenWidget.value) return false
  if (bindingUnavailable.value) return false
  // Hover validity/scene readiness belongs to the floating surface. A missing
  // PLC point is a field fallback, not a reason to blur the object's identity.
  if (props.runtimeContext.tooltipScope) return ['dataset','database','http_api','business'].includes(dataBinding.value.mode) && !databaseRecord.value
  if (type.value === 'business_summary') return businessLoading.value
  // External-only displays never receive a PLC first-frame signal. The actual
  // binding response (good or failed) completes this widget's loading state.
  if(['dataset','database','http_api','business'].includes(dataBinding.value.mode))return !databaseRecord.value
  return props.dataReady !== true
})

function firstBusinessValue(row, keys = []) {
  for (const key of keys) {
    const value = row?.[key]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return '--'
}

function businessRowTitle(row) {
  if(dataBinding.value.mode==='dataset')return firstBusinessValue(row,['name','label','id'])
  if (businessSection.value === 'batches') return firstBusinessValue(row, ['batchNo', 'batchName', 'id'])
  if (businessSection.value === 'compliance') return firstBusinessValue(row, ['signalName', 'signalId', 'deviceId'])
  if (businessSection.value === 'oee') return firstBusinessValue(row, ['deviceId', 'date'])
  return firstBusinessValue(row, ['recordTime', 'batchId', 'id', 'name', 'orderNo'])
}

function businessRowSubtitle(row) {
  if(dataBinding.value.mode==='dataset')return firstBusinessValue(row,['msg','description','message','time'])
  if (businessSection.value === 'batches') return [row?.productName, row?.status].filter(Boolean).join(' · ') || '工艺批次'
  if (businessSection.value === 'compliance') return [row?.deviceId, row?.recordTime].filter(Boolean).join(' · ') || '归档信号'
  if (businessSection.value === 'oee') return [row?.date, row?.batchCount != null ? `批次 ${row.batchCount}` : ''].filter(Boolean).join(' · ')
  return firstBusinessValue(row, ['description', 'status', 'message', 'recordTime'])
}

function businessRowValue(row) {
  if(dataBinding.value.mode==='dataset')return firstBusinessValue(row,['value','status'])
  if (businessSection.value === 'batches') {
    const progress = Number(row?.progress)
    return Number.isFinite(progress) ? `${progress.toFixed(0)}%` : firstBusinessValue(row, ['status', 'currentStep'])
  }
  if (businessSection.value === 'compliance') {
    const value = row?.value ?? row?.rawValue
    return value === null || value === undefined || value === '' ? '--' : `${value}`
  }
  if (businessSection.value === 'oee') {
    const value = row?.utilizationRate
    return value === null || value === undefined ? '--' : `${Number(value).toFixed(1)}%`
  }
  return firstBusinessValue(row, ['energy', 'energyKwh', 'value', 'status'])
}

const boundValue = computed(() => {
  const binding = dataBinding.value
  if (binding.mode === 'static') return content.value.value
  if (binding.mode === 'dataset') return ['good','empty'].includes(databaseRecord.value?.quality) ? (databaseRecord.value?.value ?? null) : null
  if (binding.mode === 'database' || binding.mode === 'http_api') return databaseRecord.value?.value ?? null
  if (binding.mode === 'plc' || binding.pointId || binding.point_id) {
    if (pointRecord.value && pointRecord.value.value !== undefined) return pointRecord.value.value
    if(binding.requireConfiguredPoint || binding.pointKey)return null
    const deviceId = sampledDevice.value.id
    const deviceData = sampledDevice.value.reading
    const fromDevice = getByPath(deviceData, binding.path)
    if (fromDevice !== undefined) return fromDevice
    const fromStatus = getByPath(sampledDevice.value.status, binding.path)
    if (fromStatus !== undefined) return fromStatus
    return null
  }
  const path = binding.path || binding.source
  if (path) return getWidgetValue(path)
  return content.value.value
})

const boundQuality = computed(() => {
  if (dataBinding.value.mode === 'static') return 'good'
  const hoverQuality = tooltipPathQuality(props.runtimeContext, dataBinding.value.path || dataBinding.value.source)
  if (hoverQuality && dataBinding.value.mode === 'runtime') return hoverQuality
  if (props.runtimeContext.tooltipScope && (!dataBinding.value.mode || dataBinding.value.mode === 'static')) return 'good'
  if (['database', 'http_api', 'dataset', 'business'].includes(dataBinding.value.mode)) return databaseRecord.value?.quality || (databaseRecord.value?.error ? 'bad' : 'stale')
  const binding = dataBinding.value
  if(binding.mode==='plc' && (binding.requireConfiguredPoint || binding.pointKey) && !pointRecord.value)return 'stale'
  const deviceId = binding.deviceId || binding.device_id
  const quality = pointRecord.value?.quality
    || getByPath(sampledDevice.value.reading?.quality, String(binding.path || '').replace(/^device\./,''))
    || sampledDevice.value.status?.quality
  if (quality) return quality
  return !props.preview && (binding.mode === 'plc' || binding.pointId || binding.point_id) ? 'stale' : 'good'
})

function numericValue(value) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function boundedDecimals(value, fallback = 1) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.min(8, Math.trunc(number))) : fallback
}

function formatValue(value = boundValue.value) {
  const linkedMetadata = props.runtimeContext.tooltipScope && dataBinding.value.mode === 'runtime'
    && tooltipMetadataPath(dataBinding.value.path || dataBinding.value.source)
  const fallback = linkedMetadata ? '—' : content.value.fallback ?? '--'
  if (props.runtimeContext.tooltipScope && boundQuality.value !== 'good') return fallback
  if (value === undefined || value === null || value === '') return fallback
  const mapped = linkedMetadata
    ? undefined : mappedWidgetValue(value, content.value.valueMap)
  if (mapped !== undefined) return mapped
    if (dataBinding.value.mode === 'dataset' && databaseRecord.value?.columns?.find(column => column.name === dataBinding.value.datasetField)?.type === 'string') return String(value)
  if (typeof value === 'boolean') return value ? (content.value.onText ?? '正常') : (content.value.offText ?? '停止')
  const number = Number(value)
  if (Number.isFinite(number)) {
    const decimals = boundedDecimals(dataBinding.value.decimals ?? 1)
    return number.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
  }
  return String(value)
}

function conditionMatches(condition, value) {
  const operator = condition?.operator || '=='
  const target = condition?.value
  const number = numericValue(value)
  const targetNumber = numericValue(target)
  if (operator === 'truthy') return !!value
  if (operator === 'falsy') return !value
  if (operator === '==') return String(value) === String(target) || (number !== null && targetNumber !== null && number === targetNumber)
  if (operator === '!=') return !conditionMatches({ ...condition, operator: '==' }, value)
  if (number === null || targetNumber === null) return false
  if (operator === '>') return number > targetNumber
  if (operator === '>=') return number >= targetNumber
  if (operator === '<') return number < targetNumber
  if (operator === '<=') return number <= targetNumber
  return false
}

const activeCondition = computed(() => conditions.value.find(condition => conditionMatches(condition, boundValue.value)) || null)
const conditionAnimation = computed(() => activeCondition.value?.animation || 'none')
const animationType = computed(() => conditionAnimation.value !== 'none' ? conditionAnimation.value : (animation.value.type || 'none'))
const animationClass = computed(() => animationType.value === 'none' ? '' : `widget-animation-${animationType.value}`)

function cssSize(value, fallback = undefined) {
  if (value === undefined || value === null || value === '') return fallback
  return typeof value === 'number' ? `${value}px` : String(value)
}

const shellStyle = computed(() => {
  const style = widgetStyle.value
  const condition = activeCondition.value || {}
  const configuredBackgroundOpacity = Number(style.backgroundOpacity)
  const backgroundOpacity = Number.isFinite(configuredBackgroundOpacity)
    ? Math.max(0, Math.min(1, configuredBackgroundOpacity))
    : 0.22
  const subtleOpacity = Math.max(0, Math.min(1, backgroundOpacity * 0.72))
  const brandOpacity = Math.max(0, Math.min(1, backgroundOpacity * 1.25))
  const marqueeOpacity = Math.max(0, Math.min(1, backgroundOpacity * 1.1))
  const glassBackground = `linear-gradient(135deg, rgba(88, 79, 137, ${backgroundOpacity}) 0%, rgba(43, 41, 78, ${backgroundOpacity * .6}) 100%)`
  const subtleGlassBackground = `linear-gradient(135deg, rgba(91, 81, 143, ${subtleOpacity}) 0%, rgba(48, 43, 83, ${subtleOpacity * 0.45}) 100%)`
  const brandBackground = `linear-gradient(105deg, rgba(91, 77, 135, ${brandOpacity}) 0%, rgba(48, 40, 82, ${brandOpacity * 0.38}) 70%, transparent 100%)`
  const marqueeBackground = `rgba(70, 56, 105, ${marqueeOpacity})`
  const shadows = {
    none: 'none',
    soft: '0 14px 34px rgba(0,8,18,.24)',
    glow: '0 0 28px rgba(67,184,255,.24)',
    strong: '0 18px 48px rgba(0,6,14,.42)'
  }
  return {
    ...widgetAppearanceVariables(style, condition),
    ...surfacePresentation.value.variables,
    background: style.background ? effectiveWidgetBackground(style) : glassBackground,
    backdropFilter:surfacePresentation.value.backdrop ?? 'blur(12px) saturate(125%)',
    WebkitBackdropFilter:surfacePresentation.value.backdrop ?? 'blur(12px) saturate(125%)',
    color: condition.color || style.color,
    borderColor: condition.borderColor || style.borderColor,
    borderRadius: cssSize(style.borderRadius, undefined),
    opacity: style.opacity ?? 1,
    padding: cssSize(style.padding, undefined),
    fontSize: overlayMode.value && !isHudModule.value ? undefined : cssSize(style.fontSize, undefined),
    // Keep the already-migrated label/value hierarchy in authoring pixels.
    // The canvas scales once; brand and KPI rules own their separate sizes.
    '--hud-text-size': overlayMode.value && type.value === 'text' ? cssSize(style.fontSize) : undefined,
    // CSS custom properties are the single source of truth for HUD surfaces.
    // This lets the designer change only the panel alpha while keeping the
    // text, values and charts fully opaque.
    '--hud-panel-opacity': overlayMode.value ? backgroundOpacity : undefined,
    '--hud-glass-bg': style.background ? effectiveWidgetBackground(style) : glassBackground,
    '--hud-glass-bg-subtle': style.background ? effectiveWidgetBackground(style) : subtleGlassBackground,
    '--hud-brand-bg': overlayMode.value ? brandBackground : undefined,
    '--hud-marquee-bg': overlayMode.value ? marqueeBackground : undefined,
    '--hud-title-bg': overlayMode.value ? `rgba(129, 140, 248, ${Math.min(0.1, backgroundOpacity * 0.65)})` : undefined,
    '--hud-navigation-bg': overlayMode.value ? `linear-gradient(180deg, rgba(91, 77, 135, ${Math.min(0.86, backgroundOpacity * 1.8)}) 0%, rgba(48, 40, 82, ${Math.min(0.78, backgroundOpacity * 1.35)}) 100%)` : undefined,
    '--hud-return-bg': overlayMode.value ? `rgba(29, 29, 31, ${Math.min(0.96, backgroundOpacity * 1.8)})` : undefined,
    boxShadow: shadows[style.shadow] || style.boxShadow,
    '--widget-shadow': shadows[style.shadow] || style.boxShadow,
    '--widget-value-color': condition.color || style.valueColor || '#67d2ff',
    '--widget-on-color': style.onColor || '#49df9d',
    '--widget-off-color': style.offColor || '#7c8d9d',
    '--widget-alarm-color': style.alarmColor || '#ff625f',
    '--widget-line-color': content.value.lineColor || '#55c7ff',
    '--module-accent': surfacePresentation.value.variables['--surface-accent'] || content.value.lineColor || '#a2a7ed',
    '--hud-eyebrow-size': Number.isFinite(Number(style.eyebrowFontSize)) && Number(style.eyebrowFontSize) > 0 ? `${Math.max(8, Math.min(32, Number(style.eyebrowFontSize)))}px` : undefined,
    '--hud-eyebrow-color': style.eyebrowColor || undefined,
    animationDuration: `${Number(animation.value.duration || 1.2)}s`,
    animationDelay: `${Number(animation.value.delay || 0)}s`,
    animationIterationCount: animation.value.iteration || 'infinite'
  }
})

// Explicit null from the runtime disables an unconfigured business metric.
// A missing field in a generic renderer still gets its normal placeholder.
function pendingBusinessPath(path) {
  if (path === 'metrics.progress_percent') return props.metrics.current_output === null || props.metrics.daily_target === null
  const field = /^metrics\.(current_output|daily_target|overall_oee|energy_consumption)$/.exec(path)?.[1]
  return !!field && props.metrics[field] === null
}
const metricItems = computed(() => {
  const items = effectiveMetricItems(content.value)
  const configured=content.value.usePartPoints ? [...items,...(sampledDevice.value.part?.points || []).slice(0,6).map((point,index)=>({label:point.label || point.name || point.id,path:`selectedPart.points.${index}.value`,unitPath:`selectedPart.points.${index}.unit`}))] : items
  return configured.map((item,index) => {
    const deviceId=item.binding ? metricDeviceId(item.binding) : sampledDevice.value.id
    const source=item.binding ? bindingForDevice(item.binding,deviceId) : null
 const rawValue = item.binding ? boundMetric(item.binding,index) : metricValueSource(item) === 'field' ? getWidgetValue(item.path) : item.value
    const runtimeValue=path=>source ? metricRuntimeValue({...source,path},deviceId) : getWidgetValue(path)
    const suffix = item.suffixPath ? runtimeValue(item.suffixPath) : undefined
    const dynamicLabel = item.labelPath ? runtimeValue(item.labelPath) : undefined
    const dynamicUnit = item.unitPath || source?.unitPath ? runtimeValue(item.unitPath || source.unitPath) : source?.unit
    const hasValue = rawValue !== undefined && rawValue !== null && rawValue !== ''
    if (!hasValue && (source ? source.mode === 'runtime' && pendingBusinessPath(source.path)
        : metricValueSource(item) === 'field' && pendingBusinessPath(item.path))) return null
    const decimals = Number(item.decimals)
    const formattedValue = hasValue && typeof rawValue === 'number' && Number.isFinite(decimals)
      ? rawValue.toLocaleString(undefined, { minimumFractionDigits: boundedDecimals(decimals), maximumFractionDigits: boundedDecimals(decimals) })
      : (hasValue ? String(rawValue) : (item.fallback ?? '--'))
    return {
      label: dynamicLabel || item.label || item.path || '指标',
      value: item.suffixPath
        ? `${formattedValue}${item.separator || ''}${suffix ?? '--'}${dynamicUnit ?? item.unit ?? ''}`
        : `${formattedValue}${dynamicUnit ?? item.unit ?? ''}`,
      hasValue
    }
  }).filter(item => item && (content.value.hideEmptyItems !== true || item.hasValue))
})

const eventRows = computed(() => {
  const source = dataBinding.value.source || dataBinding.value.path
  const bound = source ? getWidgetValue(source) : null
  const rows=dataBinding.value.mode === 'dataset' ? boundQuality.value === 'good'
    ? (databaseRecord.value?.rows || []).map(row => ({ ...row, message: row.msg || row.title || row.message || row.value })) : []
    : ['database','http_api'].includes(dataBinding.value.mode) ? databaseRecord.value?.rows || []
    : Array.isArray(bound) ? bound : props.events
  const filters=content.value.eventFilters || {}
  return rows.filter(event=>{
    const factoryId=event.factory_id ?? event.factoryId
    return event.placeholder!==true && (!factoryId || !props.runtimeContext.factoryId || String(factoryId)===String(props.runtimeContext.factoryId))
      && (!filters.level || event.level===filters.level)
      && (filters.scope!=='current' || !!props.runtimeContext.deviceId && String(event.source_id || event.sourceId || event.device_id || event.deviceId)===String(props.runtimeContext.deviceId))
  })
})

const trendRows = computed(() => {
  if (widgetChartSeriesSource(content.value, dataBinding.value) === 'field') {
    const rows = getWidgetValue(widgetChartSeriesPath(content.value, dataBinding.value))
    if (Array.isArray(rows)) return rows
    // Retain the historical fallback only for an untouched legacy chart.
    // An explicit missing/blank field is empty, never an unrelated curve.
    return content.value.seriesSource === undefined && content.value.seriesPath === undefined ? props.trendPoints : []
  }
  if (dataBinding.value.mode === 'dataset') return boundQuality.value === 'good' ? (databaseRecord.value?.rows || []) : []
  if (['database', 'http_api', 'dataset'].includes(dataBinding.value.mode)) return databaseRecord.value?.rows || []
  const source = dataBinding.value.source || dataBinding.value.path
  const bound = source ? getWidgetValue(source) : null
  if (Array.isArray(bound)) return bound
  if (dataBinding.value.mode === 'static') return Array.isArray(boundValue.value) ? boundValue.value : []
  if (dataBinding.value.mode === 'plc' || dataBinding.value.pointId || scopedDeviceBinding.value && dataBinding.value.mode==='runtime' || dataBinding.value.mode==='runtime' && isTrend.value) return localTrend.value
  return content.value.seriesSource === 'binding' ? [] : props.trendPoints
})

const chartSeries = computed(() => {
  const usePrimary = widgetChartSeriesSource(content.value, dataBinding.value) === 'binding'
  if (usePrimary && dataBinding.value.mode === 'dataset' && boundQuality.value !== 'good') return []
  const recordSeries = databaseRecord.value?.series
  if (usePrimary && ['database', 'http_api', 'dataset'].includes(dataBinding.value.mode) && Array.isArray(recordSeries) && recordSeries.length) {
    return recordSeries.map((series, index) => ({
      id: series.id || `series_${index + 1}`,
      field:series.field || series.id,
      name: series.label || series.id || `数据项 ${index + 1}`,
      color: series.color || ['#55c7ff', '#45df9b', '#ffc45f', '#ff6b78'][index % 4],
      value: series.value,
      rows: Array.isArray(series.rows) ? series.rows : []
    }))
  }
  return [{
    id: 'value',
    name: content.value.seriesName || widgetTitle.value || '趋势',
    color: content.value.lineColor || '#55c7ff',
    value: boundValue.value,
    rows: trendRows.value
  }]
})
const mapRecords = computed(()=>{
 if(['dataset','http_api','database'].includes(dataBinding.value.mode))return boundQuality.value==='good' ? databaseRecord.value?.rows || [] : []
 return Array.isArray(boundValue.value)?boundValue.value:[]
})
function mapAction(event){if(props.interactive && !props.preview)emit('action',{event,widget:props.widget})}
const hasTrendData = computed(() => content.value.chartType === 'gauge' ? gaugeReading.value !== null
  : chartSeries.value.some(series => Array.isArray(series.rows) && series.rows.length > 0))

const imageUrl=computed(()=>resolveWidgetImageUrl(content.value,dataBinding.value,boundValue.value,boundQuality.value))
const textLines = computed(() => {
  if (dataBinding.value.mode === 'dataset' && content.value.datasetTextMode !== 'template') return [formatValue()]
  const rawText = Array.isArray(content.value.lines) ? content.value.lines.join('\n') : (content.value.text || content.value.label || '')
  const fallback = props.runtimeContext.tooltipScope ? rawText : rawText || widgetTitle.value || '文本组件'
  // Legacy/imported bound text must not hide live metadata behind a constant.
  // Authored static captions are unaffected; dynamic text always shows data.
  const format = props.runtimeContext.tooltipScope && dataBinding.value.mode && dataBinding.value.mode !== 'static' && !String(fallback).includes('{value}')
    ? '{value}' : String(fallback)
  return format.replaceAll('{value}', formatValue()).replace(/\{unit\}/g, (_match, offset, text) => {
    const unit = displayUnit.value
    return props.runtimeContext.tooltipScope && unit && offset > 0 && !/\s/.test(text[offset - 1]) ? ` ${unit}` : unit
  }).replace(/\{parameters\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match,key)=>String(props.parameters[key] ?? '')).split('\n').filter(Boolean)
})
// The designer copies the actual displayed text, not the binding placeholder.
// Reuse this renderer's formatting so units, mappings and parameters agree.
defineExpose({ getRenderedText: () => type.value === 'text' ? textLines.value.join('\n') : undefined })
const isHudKpi = computed(() => overlayMode.value && type.value === 'text' && textLines.value.length === 2 && textLines.value[0].startsWith('今日'))
const hudKpiValue = computed(() => splitHudKpiValue(textLines.value[1]))

const statusState = computed(() => {
  if (boundQuality.value === 'bad') return 'unknown'
  const value = boundValue.value
  // The connection/data-health label is metadata, not an arbitrary truthy
  // string. In particular NaN !== 0 must never light a disconnected device.
  if (props.runtimeContext.tooltipScope && dataBinding.value.mode === 'runtime'
    && (dataBinding.value.path || dataBinding.value.source) === 'hover.device.status') {
    return value === '数据正常' ? 'on' : value === '数据异常 / 未连接' ? 'off' : 'unknown'
  }
  if (typeof value === 'string') {
    const normalized = value.toLowerCase()
    if (['true', '1', 'on', 'running', 'online', 'normal', '正常', '运行'].includes(normalized)) return 'on'
    if (['false', '0', 'off', 'stopped', 'offline', '停止', '离线'].includes(normalized)) return 'off'
  }
  if (value === undefined || value === null || value === '') return 'unknown'
  const number = Number(value)
  return Number.isFinite(number) ? (number !== 0 ? 'on' : 'off') : 'unknown'
})

const statusText = computed(() => {
  if (props.runtimeContext.tooltipScope && dataBinding.value.mode === 'runtime'
    && tooltipMetadataPath(dataBinding.value.path || dataBinding.value.source)) {
    return boundValue.value === undefined || boundValue.value === null || boundValue.value === ''
      ? '暂无实时数据' : String(boundValue.value)
  }
  if (statusState.value === 'unknown') return content.value.unknownText ?? '离线'
  return statusState.value === 'on' ? (content.value.onText ?? '正常') : (content.value.offText ?? '停止')
})

const externalDeviceRows=computed(()=>{
 if(dataBinding.value.mode!=='dataset')return null
 if(databaseRecord.value?.quality!=='good')return []
 const fields=content.value.deviceFields || {},get=(row,key)=>row[fields[key] || key]
 const bool=value=>[true,1,'1','true'].includes(value)
 return [...new Map((databaseRecord.value.rows || []).map(row=>{
  const id=String(get(row,'id') || row.deviceId || row.device_id || '')
  return {id,name:get(row,'name') || id,online:bool(get(row,'online')),running:bool(get(row,'running')),alarm:bool(get(row,'alarm')),temp:get(row,'temp') ?? null,quality:get(row,'online')==null?'bad':'good'}
 }).filter(row=>row.id).map(row=>[row.id,row])).values()]
})
const allDeviceRows = computed(() => externalDeviceRows.value || Object.entries(props.deviceStatusMap).map(([id, value]) => {
  const fields = content.value.deviceFields || {}, get = key => value[fields[key] || key]
  return { ...value, id: String(get('id') ?? id), name: get('name'), online: get('online'), running: get('running'), alarm: get('alarm'), temp: get('temp') }
}))
const deviceRows = computed(() => allDeviceRows.value
  .filter(device => !Array.isArray(content.value.deviceIds) || !content.value.deviceIds.length || content.value.deviceIds.includes(device.id))
  .sort((a,b) => Array.isArray(content.value.deviceIds) ? content.value.deviceIds.indexOf(a.id) - content.value.deviceIds.indexOf(b.id) : 0)
  .slice(0, Number(content.value.limit || 12)))

// An unknown measurement stays unknown: do not draw an invented zero or a
// healthy-looking state while a source is disconnected or still loading.
const hudRingValue = computed(() => content.value.useBoundRing ? boundQuality.value==='good' ? numericValue(boundValue.value) : null : numericValue(getWidgetValue(content.value.chartPath || 'metrics.overall_oee')))
const hiddenBusinessRing = computed(() => !content.value.useBoundRing && hudRingValue.value === null &&
  pendingBusinessPath(content.value.chartPath || 'metrics.overall_oee'))
const usesSharedMetricRing = computed(() => !!surfacePresentation.value.skin && (
  type.value === 'metrics' && content.value.layout !== 'list'
  || type.value === 'trend' && content.value.chartType === 'gauge' && displayUnit.value === '%'
    && Number(content.value.min ?? 0) === 0 && Number(content.value.max ?? 100) === 100))
const sharedMetricRingValue = computed(() => type.value === 'trend' ? gaugeReading.value : hudRingValue.value)
const hudDeviceCounts = computed(() => {
  const rows = allDeviceRows.value
  return { total: rows.length, online: rows.filter(device => device.online && device.quality !== 'bad').length, alarms: rows.filter(device => device.alarm).length }
})
function hudDeviceState(device) {
  if (!device.online || device.quality === 'bad') return { tone: 'offline', label: hudCopy.value.offlineText }
  if (device.quality === 'stale') return { tone: 'delayed', label: hudCopy.value.staleText }
  if (device.alarm) return { tone: 'alarm', label: hudCopy.value.alarmText }
  return device.running ? { tone: 'running', label: hudCopy.value.runningText } : { tone: 'idle', label: hudCopy.value.idleText }
}
function hudEventTone(event) {
  const level = String(event.level || '').toLowerCase()
  return ['critical', 'error', 'alarm'].includes(level) ? 'critical' : ['warning', 'warn'].includes(level) ? 'warning' : 'info'
}
function hudEventTime(event) {
  const time = String(event.time || event.occurred_at || '')
  return time.match(/\d{1,2}:\d{2}(?::\d{2})?/)?.[0] || time || hudCopy.value.missingTimeText
}
function enterHudDevice(device, domEvent) {
  if (dataPending.value) return
  const configured = content.value.deviceActions?.[device.id]?.filter(event => (event.trigger || 'click') === 'click') || []
  const actions = configured.length ? configured : [{ action: 'enter_device', deviceId: device.id }]
  actions.forEach(event => emit('action', { event, widget: props.widget, domEvent }))
}
const hudTrendReading = computed(() => {
  const valueField = content.value.valueField || 'value'
  const samples = trendRows.value.map(row => numericValue(row[valueField])).filter(value => value !== null)
  const source = widgetStatSource(content.value, dataBinding.value)
  const current = source === 'series' ? samples.at(-1) ?? null
    : source === 'field' ? numericValue(content.value.statPath ? getWidgetValue(content.value.statPath) : undefined)
    : boundQuality.value === 'good' ? numericValue(boundValue.value) : null
  return { current, min: samples.length ? Math.min(...samples) : null, max: samples.length ? Math.max(...samples) : null }
})
const gaugeReading = computed(() => {
  const source = widgetStatSource(content.value, dataBinding.value)
  if (source === 'field') return hudTrendReading.value.current
  const lastSample = () => numericValue(trendRows.value.at(-1)?.[content.value.valueField || 'value'])
  if (source === 'series') return lastSample()
  if (boundQuality.value !== 'good') return null
  const current = Array.isArray(boundValue.value) ? null : numericValue(boundValue.value)
  if (current !== null) return current
  // Array-backed charts have a current sample, not a scalar Number(array).
  // Only implicit legacy series may fall back; an explicit binding stays empty.
  return content.value.statSource === undefined && !content.value.statPath
    && (Array.isArray(boundValue.value) || widgetChartSeriesSource(content.value, dataBinding.value) === 'field') ? lastSample() : null
})
function hudNumber(value, decimals = 1) {
  const number = numericValue(value)
  return number === null ? '—' : number.toLocaleString('zh-CN', { maximumFractionDigits: decimals })
}

function chartColorWithAlpha(color, alpha) {
  const source = colorChannels(color) ? color : '#8995f5'
  return colorAtOpacity(source, alpha * (colorChannels(source)?.alpha ?? 1))
}

function resizeChart() { chart?.resize() }
function disposeChart() {
  lastChartSignature=''; if (chart) { chart.dispose(); chart = null } }

// Apply the overlay art direction to every supported chart without changing
// samples, axes ranges, bindings or the designer's non-overlay preview.
function presentChart(option) {
  if(isTrend.value)configureTrendAxes(option,content.value,displayUnit.value || content.value.statUnit || '',chartRef.value?.clientHeight || 160,chartSeries.value)
  const textColor = activeCondition.value?.color || widgetStyle.value.color
  const fontScale = Math.max(10, Math.min(120, Number(widgetStyle.value.fontSize) || 14)) / 14
  if (overlayMode.value) {
    const palette = ['#8995f5', '#71cbd8', '#a59ae1', '#69c2aa', '#e2b775', '#e77f98']
    option.backgroundColor = 'transparent'
    option.color = palette
    option.textStyle = { fontFamily: HUD_FONT_TEXT, color: textColor || '#98a1b9', fontSize: 11 * fontScale }
    if (option.legend) option.legend = { ...option.legend, icon: 'circle', itemWidth: 5, itemHeight: 5, textStyle: { color: textColor || '#969fb6', fontSize: 10 * fontScale, fontFamily: HUD_FONT_TEXT } }
    if (option.tooltip) option.tooltip = { ...option.tooltip, backgroundColor: 'rgba(20,24,41,.96)', borderColor: 'rgba(150,162,214,.24)', padding: 10, textStyle: { color: textColor || '#e4e8f5', fontSize: 12 * fontScale, fontFamily: HUD_FONT_TEXT } }
    for (const axis of [option.xAxis, option.yAxis].filter(Boolean)) {
      axis.axisLabel = { ...axis.axisLabel, color: content.value.axisLabelColor || textColor || '#bac5de', fontSize: Number(content.value.axisFontSize || 11) * fontScale, fontFamily: HUD_FONT_TEXT, hideOverlap: true }
      if (axis.nameTextStyle) axis.nameTextStyle = { ...axis.nameTextStyle, color: content.value.axisLabelColor || textColor || '#bac5de', fontSize: 10 * fontScale }
      axis.axisTick = { ...axis.axisTick, show: axis.axisTick?.show === true }
      axis.axisLine = { show: false }
      if (axis.splitLine) axis.splitLine = { ...axis.splitLine,lineStyle: { ...axis.splitLine.lineStyle,color: content.value.gridColor || 'rgba(173,185,224,.18)', type: 'dashed' } }
    }
    if (fontScale !== 1 && option.grid) option.grid = { ...option.grid, top: Number(option.grid.top || 17) * fontScale, containLabel: true }
    for (const [index, series] of option.series.entries()) {
      if(series.silent && series.itemStyle?.color==='transparent')continue
      const color = option.series.length === 1 && content.value.lineColor ? content.value.lineColor
        : isHudModule.value || content.value.lineColor || databaseRecord.value?.series?.length
          ? (chartSeries.value[index]?.color || palette[index % palette.length]) : palette[index % palette.length]
      if (['line', 'bar', 'scatter'].includes(series.type)) {
        series.lineStyle = {
          ...series.lineStyle,
          color,
          width: Number(content.value.lineWidth || 2),
          ...(usesHudChartAppearance.value && series.type === 'line' ? { shadowBlur: 7, shadowColor: chartColorWithAlpha(color, .28) } : {})
        }
        const radius=Number(content.value.barRadius ?? 2)
        series.itemStyle = { ...series.itemStyle, color, borderRadius: series.type === 'bar' ? (content.value.chartType==='horizontalBar' ? [0,radius,radius,0] : [radius,radius,0,0]) : 0 }
        series.symbolSize = usesHudChartAppearance.value ? 3 : 4
        if (series.type === 'bar') series.barMaxWidth = 12
        const areaOpacity=Math.max(0,Math.min(1,Number(content.value.areaOpacity ?? .24)))
        const fillColor = content.value.areaColor || color
        if (series.areaStyle) series.areaStyle = { ...series.areaStyle, opacity: 1, color: {
          type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
          colorStops: [
            { offset: 0, color: chartColorWithAlpha(fillColor, areaOpacity) },
            { offset: .52, color: chartColorWithAlpha(fillColor, areaOpacity*.35) },
            { offset: 1, color: chartColorWithAlpha(fillColor, areaOpacity*.03) }
          ]
        } }
        if (usesHudChartAppearance.value && series.type === 'line' && Array.isArray(series.data)) {
          const sampleValue=sample=>numericValue(Array.isArray(sample)?sample[1]:sample)
          let lastIndex = series.data.length - 1
          while (lastIndex >= 0 && sampleValue(series.data[lastIndex]) === null) lastIndex -= 1
          if (lastIndex >= 0) {
            series.markPoint = {
              ...series.markPoint,
              symbol: 'circle',
              symbolSize: 7,
              label: { show: false },
              itemStyle: { color, borderColor: 'rgba(241, 244, 255, .9)', borderWidth: 1.4, shadowBlur: 9, shadowColor: chartColorWithAlpha(color, .5) },
              data: [Array.isArray(series.data[lastIndex]) ? {coord:series.data[lastIndex]} : { xAxis: lastIndex, yAxis: series.data[lastIndex] }]
            }
          }
        }
      } else if (series.type === 'pie') {
        const ring = Array.isArray(series.radius) && series.radius[0] !== '0%'
        if (ring) series.radius = [`${Number(content.value.donutRatio ?? 73)}%`, '81%']
        series.label = { ...series.label, color: textColor || series.label?.color, fontSize: 11 * fontScale, fontWeight: 400, fontFamily: HUD_FONT_TEXT, lineHeight: 17 * fontScale }
        series.itemStyle = { borderColor: 'transparent', borderWidth: 1 }
        series.labelLine = { length: 8, length2: 6, lineStyle: { color: '#606d8d' } }
        series.data = series.data.map((item, i) => ({ ...item, itemStyle: { ...item.itemStyle, color: series.silent && i === 1 ? 'rgba(143,155,204,.14)' : palette[i % palette.length] } }))
      } else if (series.type === 'gauge') {
        series.startAngle = 180
        series.endAngle = 0
        series.center = ['50%', '70%']
        series.progress = { ...series.progress, width: 4, itemStyle: { color } }
        series.axisLine = { lineStyle: { width: 4, color: [[1, 'rgba(143,155,204,.15)']] } }
        series.pointer = { show: false }
        series.axisLabel = { color: textColor || '#8590aa', distance: 8, fontSize: 8 * fontScale, fontFamily: HUD_FONT_TEXT, formatter: value => value === series.min || value === series.max ? String(value) : '' }
        series.splitLine = { length: 4, distance: -8, lineStyle: { color: '#687493', width: 1 } }
        series.detail = { ...series.detail, color: textColor || '#edf0fa', fontSize: 22 * fontScale, fontFamily: HUD_FONT_NUMBER, fontWeight: 600, offsetCenter: [0, '-12%'] }
      }
    }
  }
  chart.setOption(realtimeChartOption(option, props.nativeRealtime), true, true)
}

const chartSignature=computed(()=>{
  // Do not traverse whole metrics/events/business snapshots for every card.
  // A chart subscribes only to the values that enter its actual option.
  if (usesSharedMetricRing.value || !isTrend.value && type.value!=='metrics' || type.value==='metrics' && (content.value.layout==='list' || hiddenBusinessRing.value)) return ''
  return JSON.stringify([type.value,overlayMode.value,props.preview,content.value,widgetStyle.value,boundQuality.value,displayUnit.value,activeCondition.value?.color,
    scopedDeviceBinding.value?sampledDevice.value.id:'',isTrend.value?chartSeries.value:hudRingValue.value,
    isTrend.value && content.value.chartType === 'gauge' ? gaugeReading.value : null])
})
function renderChart() {
  if (widgetDisposed) return
  const signature=chartSignature.value
  if (!signature) { disposeChart(); return }
  if (!chartRef.value) return
  if(chart && signature===lastChartSignature)return
  lastChartSignature=signature
  if (!chart) chart = echarts.init(chartRef.value)
  if (isTrend.value) {
    const timeField = content.value.categoryField || content.value.timeField || 'time'
    const valueField = content.value.valueField || 'value'
    const chartType = content.value.chartType || 'line'
    const sourceSeries = chartSeries.value
    const legendPosition = content.value.legendPosition || 'top'
    const legend = {
      show: content.value.showLegend !== false && sourceSeries.length > 1,
      orient: legendPosition === 'right' ? 'vertical' : 'horizontal',
      top: legendPosition === 'bottom' ? undefined : (legendPosition === 'right' ? 'middle' : 0),
      bottom: legendPosition === 'bottom' ? 0 : undefined,
      right: legendPosition === 'right' ? 0 : undefined,
      textStyle: { color: '#9fb5c6', fontSize: 10, fontFamily: HUD_FONT_TEXT }
    }
    const common = {
      animation: isHudModule.value || !props.preview,
      animationDuration: 500,
      animationDurationUpdate: 450,
      color: sourceSeries.map(series => series.color),
      tooltip: { trigger: ['pie', 'donut', 'gauge'].includes(chartType) ? 'item' : 'axis', backgroundColor: 'rgba(8,20,32,.94)', borderColor: 'rgba(86,181,238,.3)', textStyle: { color: '#fff', fontFamily: HUD_FONT_TEXT } },
      legend
    }
    const extended=extendedChartOption(chartType,{common,sourceSeries,content:content.value,binding:dataBinding.value})
    if(extended){presentChart(extended);return}
    if (chartType === 'pie' || chartType === 'donut') {
      presentChart({ ...common, series: [{
        type: 'pie', radius: chartType === 'donut' ? [`${Number(content.value.donutRatio ?? 48)}%`, '76%'] : ['0%', '76%'], center: ['50%', '55%'],
        label: { show: content.value.showDataLabel !== false, color: '#dcebf6', fontFamily: HUD_FONT_TEXT, formatter: '{b}\n{c}' },
        itemStyle: { borderColor: 'rgba(8,20,32,.8)', borderWidth: 2 },
        data: sourceSeries.filter(series => dataBinding.value.mode !== 'dataset' || numericValue(series.value) !== null).map(series => ({ name: series.name, value: Number(series.value) || 0, itemStyle: { color: series.color } }))
      }] })
      return
    }
    if (chartType === 'gauge') {
      const reading = gaugeReading.value
      const { min: minimum, max: maximum } = gaugeChartRange(content.value, reading, displayUnit.value)
      const missing = reading === null
      presentChart({ ...common, series: [{
        type: 'gauge', min: minimum, max: maximum, radius: '88%', center: ['50%', '58%'],
        progress: { show: !missing, width: 13 }, axisLine: { lineStyle: { width: 13 } }, axisTick: { show: false }, splitLine: { length: 8 },
        axisLabel: { color: '#829bae', distance: 18, fontSize: 9, fontFamily: HUD_FONT_TEXT }, pointer: { show: !missing, width: 4 },
        detail: { color: '#eef7ff', fontSize: 18, fontFamily: HUD_FONT_NUMBER, fontWeight: 600, offsetCenter: [0, '64%'], formatter: missing ? '—' : `{value}${displayUnit.value}` },
        data: [{ value: reading, name: content.value.seriesName || widgetTitle.value }]
      }] })
      return
    }
    const rowsForAxis = sourceSeries.find(series => series.rows.length)?.rows || []
    const isBar = ['bar', 'stackedBar'].includes(chartType)
    presentChart({
      ...common,
      grid: { left: content.value.showAxis === false ? 12 : 45, right: legendPosition === 'right' && legend.show ? 90 : 18, bottom: legendPosition === 'bottom' && legend.show ? 34 : 28, top: legendPosition === 'top' && legend.show ? 30 : 18 },
      xAxis: { show: content.value.showAxis !== false, type: 'category', boundaryGap: isBar, data: rowsForAxis.map(point => point[timeField]), axisLine: { lineStyle: { color: 'rgba(180,215,238,.18)' } }, axisLabel: { color: '#8fa6b8' } },
      yAxis: { show: content.value.showAxis !== false, type: 'value', scale: isHudModule.value, splitNumber: isHudModule.value ? 3 : 5, axisLabel: { color: '#8fa6b8' }, splitLine: { lineStyle: { color: 'rgba(180,215,238,.08)' } } },
      series: sourceSeries.map(series => ({
        name: series.name,
        type: isBar ? 'bar' : (chartType === 'scatter' ? 'scatter' : 'line'),
        stack: chartType === 'stackedBar' ? 'total' : undefined,
        smooth: !isBar && chartType !== 'scatter' && content.value.smooth !== false,
        showSymbol: chartType === 'scatter' || content.value.showSymbol === true,
        symbolSize: chartType === 'scatter' ? 8 : 5,
        lineStyle: { color: series.color, width: Number(content.value.lineWidth || 2) },
        itemStyle: { color: series.color, borderRadius: isBar ? Number(content.value.barRadius ?? 4) : 0 },
        label: { show: content.value.showDataLabel === true, color: '#dcebf6', fontFamily: HUD_FONT_TEXT, position: isBar ? 'top' : 'top' },
        areaStyle: chartType === 'area' ? { color: series.color, opacity: Number(content.value.areaOpacity ?? .2) } : undefined,
        data: series.rows.map(point => point[valueField])
      }))
    })
    return
  }
  const chartValue = hudRingValue.value
  const missing = chartValue === null
  presentChart({
    animation: !props.preview,
    series: [{
      type: 'pie', radius: ['64%', '82%'], silent: true,
      label: { show: true, position: 'center', formatter: missing ? '—' : `${chartValue.toFixed(1)}%\n${content.value.chartLabel ?? 'OEE'}`, color: '#eaf6ff', fontFamily: HUD_FONT_TEXT, fontSize: 15, fontWeight: 600 },
      itemStyle: { borderColor: '#12202d', borderWidth: 2 },
      data: [
        { value: missing ? 0 : chartValue, itemStyle: { color: content.value.chartColor || '#4fd09a' } },
        { value: missing ? 100 : Math.max(0, 100 - chartValue), itemStyle: { color: 'rgba(122,151,171,.2)' } }
      ]
    }]
  })
}

const filterError = ref('')
function changeParameter(event) {
  if (!props.interactive) return
  const control = content.value.control || 'select'
  let value = control === 'checkbox' ? event.target.checked : event.target.value
  if (control === 'select') value = (content.value.options || [])[Number(event.target.value)]?.value ?? ''
  const definition=props.parameterDefinitions.find(p=>p.key===content.value.parameterKey)
  try { if (definition) value=parameterValue(value,definition.type,definition.label);filterError.value='' } catch(error) {filterError.value=error.message;return}
  emit('action', {event:{action:'set_parameter',parameterKey:content.value.parameterKey,value},widget:props.widget})
  triggerEvents('change', event)
}
watch(()=>props.parameters,()=>{filterError.value=''}, {deep:true})
const selectedOptionIndex = computed(() => (content.value.options || []).findIndex(option => String(option.value) === String(props.parameters[content.value.parameterKey] ?? '')))
function triggerEvents(trigger, domEvent) {
  widgetEvents.value.filter(event => (event.trigger || 'click') === trigger).forEach(event => emit('action', { event, widget: props.widget, domEvent }))
}

// A sample update must not invalidate the history request for the same series.
const historyKey = computed(() => {
  if (!localHistoryEnabled.value) return ''
  const binding = dataBinding.value
  const mapScope = /^map(?:\.|$)/.test(binding.path || '') ? props.mapData.code || props.runtimeContext.viewId : ''
  return JSON.stringify([props.runtimeContext.factoryId, playback.value.device?.id || binding.deviceId || binding.device_id,
    props.runtimeContext.partId, mapScope, binding.mode, binding.pointKey, binding.path,
    pointRecord.value?.id ?? binding.pointId ?? binding.point_id, pointRecord.value?.sourceMode])
})

function rememberTrend(key, rows) {
  localHistories.delete(key)
  if (localHistories.size >= 32) localHistories.delete(localHistories.keys().next().value)
  localHistories.set(key, rows)
  localTrend.value = rows
}

async function loadStoredHistory(){
  clearTimeout(historyLoadTimer);const version=++historyGeneration,key=historyKey.value
  const pointId=pointRecord.value?.id,deviceId=playback.value.device?.id || dataBinding.value.deviceId || dataBinding.value.device_id,factoryId=props.runtimeContext.factoryId
  if (!key || !pointId || !deviceId || !factoryId || !props.dataReady || pointRecord.value?.sourceMode === 'external') {
    historyClient.cancel()
    return
  }
  const seconds=trendWindowSeconds(content.value.timeWindowSeconds),limit=content.value.historyLength || 2000,now=Date.now()
  try{
    const result=await historyClient.read({factoryId,deviceId,pointId,sourceMode:pointRecord.value?.sourceMode},{windowSeconds:seconds,limit,now})
    if(!result || widgetDisposed || version!==historyGeneration || key!==historyKey.value)return
    const merged=new Map(result.rows.map(row=>[row.timestamp,row]))
    for(const row of localHistories.get(key)||[])if(row.timestamp>=now-seconds*1000)merged.set(row.timestamp,row)
    const rows=compactTrendRows([...merged.values()].sort((a,b)=>a.timestamp-b.timestamp),limit)
    rememberTrend(key, rows)
    historyLoadError.value=result.storage?.status==='error'?result.storage.stage==='journal'?'历史写盘失败，请检查磁盘；部分采样尚未安全保存':'历史入库异常；采样在本机可靠队列中待重试':''
  }catch(error){if(!widgetDisposed && version===historyGeneration)historyLoadError.value='历史读取失败，当前仅显示已收到的实时数据'}
  finally{if(!widgetDisposed && version===historyGeneration){historyLoadTimer=setTimeout(loadStoredHistory,15000);historyLoadTimer?.unref?.()}}
}
watch(historyKey, key => { localTrend.value = localHistories.get(key) || [] }, { flush: 'sync' })
watch([historyKey, () => localHistoryEnabled.value && pointRecord.value?.id,
  () => content.value.timeWindowSeconds, () => content.value.historyLength, () => props.dataReady], () => {
  historyLoadError.value = ''
  void loadStoredHistory()
}, { immediate: true })

watch(() => localHistoryEnabled.value ? [boundValue.value,historyClock.value] : null, sample => {
  if (!sample) return
  const [value]=sample
  const number = numericValue(value)
  const sourceTime=pointRecord.value?.lastReadAt || pointRecord.value?.timestamp || sampledDevice.value.reading?.timestamp || (/^map(?:\.|$)/.test(dataBinding.value.path || '') ? props.mapData.timestamp : null)
  const now = boundQuality.value !== 'good' ? historyClock.value : typeof sourceTime === 'string' ? Date.parse(sourceTime) : Number(sourceTime || historyClock.value)
  if(number===null && !localTrend.value.length)return
  const key = historyKey.value
  const rows=appendTrendSample(localHistories.get(key)||[],{timestamp:now,value:number,quality:boundQuality.value},{limit:content.value.historyLength || 120,windowSeconds:content.value.timeWindowSeconds || 600})
  rememberTrend(key, rows)
})

function releaseChart() {
  window.removeEventListener('resize', resizeChart)
  chartResizeObserver?.disconnect()
  chartResizeObserver = null
  disposeChart()
}

watch(chartRef, element => {
  releaseChart()
  if (!element || widgetDisposed) return
  if (typeof ResizeObserver !== 'undefined') {
    chartResizeObserver = new ResizeObserver(resizeChart)
    chartResizeObserver.observe(element)
  }
  window.addEventListener('resize', resizeChart)
  nextTick(renderChart)
})

watch(chartSignature,renderChart,{flush:'post'})

onUnmounted(() => {
  widgetDisposed = true
  ++historyGeneration
  clearTimeout(historyLoadTimer)
  historyClient.dispose()
  localHistories.clear()
  if(!props.runtimeContext.tooltipScope)playbackController.remove(props.widget)
  releaseChart()
})
</script>

<template>
  <div
    class="widget-shell industrial-panel"
    :class="[
      `widget-kind-${type}`,
      { 'overlay-mode': overlayMode },
      { 'hud-brand': overlayMode && widget.id === 'heat_header_brand' },
      { 'hud-ring-only': overlayMode && widget.id === 'reference_oee_ring' },
      { 'text-is-kpi': isHudKpi },
      { 'hud-heading': overlayMode && type === 'text' && textLines[0]?.trim().startsWith('▸') },
      { 'text-is-state': overlayMode && type === 'text' && textLines.length === 1 && ['正常', '运行中', '在线', '报警', '离线', '停止', '待机'].includes(textLines[0]) },
      { 'data-pending': dataPending },
      { 'hud-module-shell': isHudModule },
      { 'hud-module-compact': isHudModule && (content.compact ?? (isTrend && Number(widget.frame?.height || 300) <= 260)) },
      { 'widget-surface-glass': surfacePresentation.skin === 'glass', 'widget-surface-inline': surfacePresentation.skin === 'inline', 'has-surface-backdrop': surfacePresentation.backdrop !== undefined },
      { 'has-authored-padding': widgetStyle.padding !== undefined, 'has-authored-radius': widgetStyle.borderRadius !== undefined, 'has-authored-border': !!(activeCondition?.borderColor || widgetStyle.borderColor), 'has-authored-shadow': !!widgetStyle.shadow || !!widgetStyle.boxShadow },
      animationClass,
      `quality-${boundQuality}`,
      { interactive: widgetEvents.length > 0 }
    ]"
    :style="shellStyle"
    @click="triggerEvents('click', $event)"
    @dblclick="triggerEvents('doubleClick', $event)"
    @mouseenter="setPlaybackHovered(true)"
    @mouseleave="setPlaybackHovered(false)"
  >
    <div v-if="widgetTitle && content.showTitle !== false && !isHudModule && !['image', 'navigation', 'return_button'].includes(type)" class="widget-title"><i></i><span>{{ widgetTitle }}</span></div>

    <div v-if="scopedDeviceBinding && activeDeviceName && content.showDeviceLabel!==false && !['text','image','container'].includes(type)" class="widget-device-heading"><span>{{activeDeviceName}}</span><small v-if="playback.total>1">{{playback.index+1}} / {{playback.total}}</small></div>
    <header v-if="isHudModule && content.showTitle !== false" class="hud-module-heading">
      <span><small v-if="hudCopy.eyebrow" class="hud-module-eyebrow">{{ hudCopy.eyebrow }}</small><strong v-if="widgetTitle">{{ widgetTitle }}</strong></span>
      <svg class="hud-module-icon" :class="`icon-${type}`" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path v-if="type === 'hud_alarm_panel'" d="M12 3 2.8 19h18.4L12 3Zm0 5.5v5.3m0 2.7v.2"/>
        <path v-else-if="type === 'hud_device_status'" d="M3.5 5.5h17v11h-17zM8 20.5h8m-4-4v4m-5-8h3l1.8-3 2.7 5.7 1.6-3.2H19"/>
        <g v-else-if="type === 'hud_kpi_panel'"><path d="M3.7 15.8a8.4 8.4 0 1 1 16.6 0"/><path d="M12 13.8 16.4 9.6M6.6 15.8h10.8"/><circle cx="12" cy="14" r="1.1"/></g>
        <path v-else d="M3.5 19.5h17m-16-3 4.2-4.6 3.6 2.6 6.7-8m-3.8 0H19v4.2"/>
      </svg>
    </header>

    <Transition name="widget-data-fade">
      <div v-if="dataPending" key="data-loading" :class="['widget-data-placeholder', { 'hud-loading-skeleton': isHudModule }, `loading-${type}`]" aria-live="polite">
        <template v-if="isHudModule && type === 'hud_kpi_panel'">
          <div class="hud-skeleton-kpi"><i class="hud-skeleton-ring"></i><span><i></i><i></i><i></i></span></div>
        </template>
        <template v-else-if="isHudModule && type === 'hud_device_status'">
          <div class="hud-skeleton-rows"><i v-for="index in 4" :key="index"><b></b><span></span><em></em></i></div>
        </template>
        <template v-else-if="isHudModule && type === 'hud_alarm_panel'">
          <div class="hud-skeleton-events"><i v-for="index in 3" :key="index"><b></b><span><em></em><em></em></span></i></div>
        </template>
        <template v-else-if="isHudModule && type === 'hud_chart_dock'">
          <div class="hud-skeleton-trend"><span></span><svg viewBox="0 0 320 92" preserveAspectRatio="none" aria-hidden="true"><path d="M0 70 C22 66 24 47 46 53 S75 73 96 56 124 45 144 51 164 64 188 46 216 54 236 37 265 40 280 27 305 33 320 14" /></svg></div>
        </template>
        <template v-else>
          <span class="widget-skeleton-line is-wide"></span>
          <span class="widget-skeleton-line"></span>
          <span class="widget-skeleton-line is-short"></span>
        </template>
        <small>正在同步当前数据</small>
      </div>
    </Transition>

    <div v-if="bindingUnavailable" class="widget-binding-notice" role="status" aria-live="polite">{{ bindingUnavailable }}</div>

    <template v-if="type === 'hud_kpi_panel'">
      <div class="hud-module-kpis" :class="{ 'without-ring': content.showRing === false || hiddenBusinessRing }">
        <HudMetricRing v-if="content.showRing !== false && !hiddenBusinessRing" :value="hudRingValue" :label="hudCopy.chartLabel" />
        <dl class="hud-module-stat-list"><div v-for="(item,index) in metricItems" :key="index"><dt><i :class="`stat-dot-${index % 3}`"></i>{{ item.label }}</dt><dd>{{ item.value }}</dd></div></dl>
      </div>
      <p v-if="hudCopy.note" class="hud-module-note">{{ hudCopy.note }}</p>
    </template>

    <template v-else-if="type === 'hud_device_status'">
      <div class="hud-module-summary"><span>{{ hudCopy.onlineLabel }} <b>{{ dataPending ? '—' : hudDeviceCounts.online }}</b><small>/ {{ hudDeviceCounts.total }}</small></span><span class="hud-alarm-summary">{{ hudCopy.alarmLabel }} <b>{{ dataPending ? '—' : hudDeviceCounts.alarms }}</b></span></div>
      <div class="hud-module-devices">
        <button v-for="(device,index) in deviceRows" :key="device.id" type="button" :class="['hud-module-device', `state-${hudDeviceState(device).tone}`]" :disabled="dataPending" :aria-label="`查看${device.name || device.id}设备详情`" @click.stop="enterHudDevice(device,$event)">
          <span class="hud-device-index">{{ String(index + 1).padStart(2,'0') }}</span><span class="hud-device-name">{{ device.name || device.id }}</span>
          <span v-if="content.showTemperature" class="hud-device-temp">{{ hudNumber(device.temp) }}<small v-if="hudCopy.temperatureUnit"> {{ hudCopy.temperatureUnit }}</small></span>
          <span class="hud-device-state"><i></i>{{ hudDeviceState(device).label }}</span><span class="hud-device-chevron">›</span>
        </button>
        <div v-if="!deviceRows.length && !dataPending" class="hud-module-empty">{{ hudCopy.emptyText }}<small v-if="hudCopy.emptyHint">{{ hudCopy.emptyHint }}</small></div>
      </div>
    </template>

    <template v-else-if="type === 'hud_alarm_panel'">
      <ol class="hud-module-events"><li v-for="(event,index) in eventRows.slice(0, content.limit || 6)" :key="event.id || `${event.time}-${index}`" :class="hudEventTone(event)"><i class="hud-event-dot"></i><div><time v-if="content.showTime !== false">{{ hudEventTime(event) }}</time><p>{{ event.msg || event.title || event.message || hudCopy.fallbackEventText }}</p></div><span v-if="content.showLevel !== false" class="hud-event-level">{{ hudCopy[`${hudEventTone(event)}Label`] }}</span></li></ol>
      <div v-if="!eventRows.length && !dataPending" class="hud-module-empty">{{ hudCopy.emptyText }}<small v-if="hudCopy.emptyHint">{{ hudCopy.emptyHint }}</small></div>
    </template>

    <template v-else-if="type === 'hud_chart_dock'">
      <div class="hud-module-reading"><span>{{ hudCopy.statLabel }}<strong>{{ hudNumber(hudTrendReading.current) }}<small>{{ content.statUnit ?? displayUnit }}</small></strong></span><span class="hud-trend-range"><small v-if="hudCopy.rangeLabel">{{ hudCopy.rangeLabel }}</small>{{ hudNumber(hudTrendReading.min) }} <i>/</i> {{ hudNumber(hudTrendReading.max) }}</span></div>
      <div class="hud-module-chart"><div ref="chartRef" class="widget-chart"></div><span v-if="!dataPending && !hasTrendData && hudCopy.emptyText" class="hud-chart-empty">{{ hudCopy.emptyText }}</span></div>
    </template>

    <template v-else-if="type === 'navigation'">
      <div class="navigation-widget-preview">
        <div class="navigation-preview-status">
          <span class="navigation-preview-dot"></span>
          <span>{{ navigationCopy.projectLabel }}</span>
          <strong>{{ navigationCopy.statusText }}</strong>
        </div>
      </div>
    </template>

    <template v-else-if="type === 'return_button'">
      <div class="return-button-widget-preview" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M15.25 4.75 8 12l7.25 7.25" /></svg>
      </div>
    </template>

    <template v-else-if="type === 'map_region_list'">
      <MapRegionList :rows="mapRecords" :content="content" :title="mapListTitle(content,mapData)" @action="mapAction" />
    </template>

    <template v-else-if="type === 'metrics'">
      <div class="metrics-layout" :class="{ 'list-only': content.layout === 'list' || hiddenBusinessRing }"><HudMetricRing v-if="usesSharedMetricRing && !hiddenBusinessRing" :value="sharedMetricRingValue" :label="content.chartLabel ?? 'OEE'" /><div v-else-if="content.layout !== 'list' && !hiddenBusinessRing" ref="chartRef" class="widget-chart"></div><div class="metric-list"><div v-for="item in metricItems" :key="item.label" class="metric-row"><span>{{ item.label }}</span><strong>{{ item.value }}</strong></div><p v-if="!metricItems.length" class="metric-empty">{{ content.emptyText ?? '暂无指标数据' }}</p></div></div>
    </template>

    <template v-else-if="type === 'trend'">
      <HudMetricRing v-if="usesSharedMetricRing" :value="sharedMetricRingValue" :label="content.chartLabel || ''" />
      <div v-else ref="chartRef" class="widget-chart trend-chart"></div>
      <div v-if="!usesSharedMetricRing && !dataPending && !hasTrendData" class="widget-data-empty">{{ content.emptyText ?? '暂无趋势数据' }}</div>
    </template>

    <template v-else-if="type === 'alarm_list'">
      <ul class="alarm-list"><li v-for="(event, index) in eventRows.slice(0, content.limit || 5)" :key="event.id || index"><span class="rank" :class="event.level">{{ index + 1 }}</span><span class="alarm-txt"><small v-if="content.showTime !== false">{{ event.time || event.occurred_at || '--' }}</small>{{ event.msg || event.title || event.message }}</span><span v-if="content.showLevel !== false" class="tag" :class="event.level">{{ event.level || 'info' }}</span></li></ul>
    </template>

    <template v-else-if="type === 'business_summary'">
      <div class="business-summary">
          <div class="business-toolbar"><span>{{ businessSectionLabel }}</span><small v-if="content.showSource !== false">{{ databaseRecord?.source?.connectionId || businessData?.source?.connectionId || '未配置只读连接' }}</small></div>
          <div v-if="businessLoading" class="business-empty"><strong>读取中</strong></div>
          <div v-else-if="businessUnavailable" class="business-empty"><strong>{{ content.unavailableText || '数据暂不可用' }}</strong></div>
          <div v-else-if="!businessRows.length" class="business-empty"><strong>{{ content.emptyText || '暂无记录' }}</strong></div>
        <div v-else class="business-rows"><div v-for="(row, index) in businessRows" :key="row.id || row.batchNo || `${businessSection}-${index}`" class="business-row"><span><strong>{{ businessRowTitle(row) }}</strong><small>{{ businessRowSubtitle(row) }}</small></span><b>{{ businessRowValue(row) }}</b></div></div>
      </div>
    </template>

    <template v-else-if="type === 'marquee'">
      <div class="marquee-content-wrap"><div class="marquee-content" :style="{ animationDuration: (content.speed || 30) + 's' }"><template v-for="copy in 2" :key="copy"><span v-for="(event,index) in eventRows" :key="`${copy}-${event.id || index}`" class="marquee-item" :class="event.level">[{{ event.time || event.occurred_at || '--' }}] {{ event.msg || event.title || event.message }}</span></template></div></div>
    </template>

    <div v-else-if="type === 'filter'" class="parameter-filter" @click.stop @dblclick.stop @pointerdown.stop>
      <select v-if="(content.control || 'select') === 'select'" :value="selectedOptionIndex" :aria-label="widgetTitle || content.parameterKey" :disabled="!interactive || !content.parameterKey" @change="changeParameter"><option disabled value="-1">{{ content.placeholder || '请选择' }}</option><option v-for="(option,index) in content.options" :key="index" :value="index">{{ option.label }}</option></select>
      <label v-else-if="content.control === 'checkbox'"><input type="checkbox" :checked="parameters[content.parameterKey] === true" :disabled="!interactive" :aria-label="widgetTitle || content.parameterKey" @change="changeParameter" />{{ content.placeholder }}</label>
      <input v-else :type="['number','date'].includes(content.control) ? content.control : 'text'" :value="parameters[content.parameterKey] ?? ''" :placeholder="content.placeholder" :aria-label="widgetTitle || content.parameterKey" :disabled="!interactive || !content.parameterKey" @change="changeParameter" />
      <small v-if="filterError" class="filter-error" role="alert">{{filterError}}</small>
    </div>
    <template v-else-if="type === 'text'">
      <div v-if="isHudKpi" class="text-widget-body hud-kpi-body">
        <p class="hud-kpi-label">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path v-if="widget.id === 'energy_value'" d="m11.4 1.8-7 9h5l-.8 7.4 7-10h-5z"/><path v-else d="M3 17V9h3v8zm5.5 0V3h3v14zm5.5 0V6h3v11z"/></svg>
          <span>{{ textLines[0] }}</span>
        </p>
        <p class="hud-kpi-value"><span>{{ hudKpiValue.value }}</span><small v-if="hudKpiValue.unit">{{ hudKpiValue.unit }}</small></p>
      </div>
      <div v-else class="text-widget-body" :style="{ textAlign: content.align || 'left' }"><p v-for="(line,index) in textLines" :key="index">{{ line }}</p></div>
    </template>

    <template v-else-if="type === 'value'">
      <div class="value-widget-body" :class="`shape-${content.shape || 'card'}`" :style="runtimeContext.tooltipScope ? { textAlign: content.align || 'left' } : undefined"><span v-if="!runtimeContext.tooltipScope || (content.label ?? widgetTitle)">{{ runtimeContext.tooltipScope ? (content.label ?? widgetTitle) : (content.label || widgetTitle) }}</span><strong>{{ formatValue() }}<small v-if="displayUnit">{{ displayUnit }}</small></strong><em v-if="boundQuality !== 'good'">{{ boundQuality === 'bad' ? '离线' : '数据延迟' }}</em></div>
    </template>

    <template v-else-if="type === 'status'">
      <div class="status-widget-body" :class="[`state-${statusState}`, `shape-${content.shape || 'lamp'}`]"><span class="status-lamp"><i></i></span><div><small>{{ content.label || widgetTitle }}</small><strong>{{ statusText }}</strong></div></div>
    </template>

    <template v-else-if="type === 'device_list'">
      <div class="device-list"><div v-for="device in deviceRows" :key="device.id" class="device-list-row" :class="[`quality-${device.quality || 'bad'}`, { alarm: device.alarm }]"><i></i><span><strong>{{ device.name || device.id }}</strong><small>{{ device.online ? (device.running ? '运行中' : '在线待机') : '通讯离线' }}</small></span><b v-if="content.showTemperature !== false">{{ device.temp ?? '--' }}<small> °C</small></b></div><p v-if="!deviceRows.length">等待设备实时数据</p></div>
    </template>

    <template v-else-if="type === 'image'">
      <img v-if="imageUrl" class="image-widget" :src="imageUrl" :alt="content.alt ?? widgetTitle" :style="{ objectFit: content.fit || 'contain' }" />
      <div v-else class="image-placeholder"><span>▧</span><strong>选择图片</strong><small>在右侧内容属性填写地址</small></div>
    </template>

    <template v-else-if="type === 'container'">
      <div v-if="showContainerPlaceholder" class="container-placeholder"><span></span><small>{{ content.previewLabel ?? '容器区域' }}</small></div>
    </template>

    <template v-else>
      <div class="unknown-widget"><strong>{{ widgetTitle || type }}</strong><small>该组件由 {{ widget.runtimeTarget || 'Unity' }} 运行时处理</small></div>
    </template>
    <small v-if="isTrend && historyLoadError" class="trend-history-warning" role="status">{{historyLoadError}}</small>
  </div>
</template>

<style scoped>
.trend-history-warning{position:absolute;bottom:3px;left:8px;right:8px;color:#d69b64;font-size:10px;line-height:1.4;z-index:2;background:rgba(20,24,35,.85);padding:3px 5px}
.widget-device-heading{display:flex;justify-content:space-between;align-items:center;gap:8px;flex:none;font-size:11px;color:#c0bce5;margin:0 0 8px;line-height:1.3}.widget-device-heading span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.widget-device-heading small{font-size:10px;color:#9996bb}

.parameter-filter{padding:8px 14px;display:flex;flex-direction:column;align-items:stretch;gap:5px;min-width:0}.filter-error{color:#f28e8e;font-size:11px}.parameter-filter select,.parameter-filter input:not([type=checkbox]){width:100%;min-width:0;padding:9px 12px;border:1px solid #8aa0b955;border-radius:8px;background:rgba(82,65,122,.3);color:#e9e2f5;font:inherit}.parameter-filter option{background:#352c4e;color:#eee8fa}.parameter-filter label{display:flex;align-items:center;gap:8px}

 .widget-shell{box-sizing:border-box;position:relative;width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:14px;border:1px solid rgba(91,169,219,.24);border-radius:14px;color:#edf7ff;background:transparent;box-shadow:none;font-family:"SF Pro Text","Inter","Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;font-synthesis:none;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;transition:border-color .18s,filter .18s,transform .18s,opacity .42s ease}.widget-shell.interactive{cursor:pointer}.widget-shell.quality-bad{filter:saturate(.72)}
 .widget-shell.data-pending> :not(.widget-title):not(.widget-data-placeholder){opacity:.18;filter:blur(1.2px);transition:opacity .42s ease,filter .42s ease}
 .widget-data-placeholder{position:absolute;z-index:4;inset:34px 12px 10px;display:grid;align-content:center;justify-items:center;gap:9px;pointer-events:none}
 .widget-binding-notice{position:absolute;z-index:5;inset:auto 10px 24px;padding:5px 7px;border-radius:5px;background:rgba(28,34,48,.88);color:#efc17c;font-size:10px;line-height:1.5;text-align:center;overflow-wrap:anywhere;pointer-events:none}
 .widget-skeleton-line{width:62%;height:8px;border-radius:99px;background:linear-gradient(90deg,rgba(141,160,207,.12),rgba(190,202,238,.35),rgba(141,160,207,.12));background-size:220% 100%;animation:widgetSkeletonShimmer 1.8s ease-in-out infinite}.widget-skeleton-line.is-wide{width:82%;height:10px}.widget-skeleton-line.is-short{width:42%;height:6px}.widget-data-placeholder small{margin-top:2px;color:rgba(187,201,231,.62);font-size:10px;letter-spacing:.04em}.widget-data-empty{position:absolute;inset:50% 0 auto;transform:translateY(-50%);color:rgba(167,183,214,.72);font-size:11px;text-align:center;pointer-events:none}.widget-data-fade-enter-active,.widget-data-fade-leave-active{transition:opacity .38s ease,transform .38s ease}.widget-data-fade-enter-from,.widget-data-fade-leave-to{opacity:0;transform:translateY(3px)}
 .widget-shell.overlay-mode{background:transparent;border-color:transparent;box-shadow:none}
 .widget-kind-navigation,.widget-kind-return_button{overflow:visible;padding:0;border-color:transparent!important;border-radius:0;background:transparent!important;box-shadow:none!important}
 .navigation-widget-preview{position:relative;width:100%;height:100%;min-height:42px;pointer-events:none}
 .navigation-preview-status{position:absolute;top:0;left:50%;display:flex;align-items:center;gap:9px;max-width:56%;min-height:34px;padding:7px 14px;transform:translateX(-50%);border:1px solid rgba(128,185,232,.28);border-radius:999px;color:#c8d8e6;background:linear-gradient(180deg,rgba(18,35,53,.86),rgba(8,20,34,.78));box-shadow:0 12px 32px rgba(0,8,18,.22);white-space:nowrap}
 .navigation-preview-status>span:not(.navigation-preview-dot){overflow:hidden;text-overflow:ellipsis;font-size:12px;font-weight:600}
 .navigation-preview-status strong{color:#f5b95e;font-size:11px;font-weight:600}
 .navigation-preview-dot{width:8px;height:8px;flex:0 0 8px;border-radius:50%;background:#4fd29a;box-shadow:0 0 0 4px rgba(79,210,154,.12),0 0 14px rgba(79,210,154,.48)}
 .return-button-widget-preview{display:grid;place-items:center;width:42px;height:42px;border:1px solid rgba(255,255,255,.14);border-radius:10px;color:rgba(255,255,255,.94);background:rgba(29,29,31,.96);box-shadow:0 8px 24px rgba(0,0,0,.24);pointer-events:none}
 .return-button-widget-preview svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.15;stroke-linecap:round;stroke-linejoin:round}
.widget-title{flex:0 0 auto;display:flex;align-items:center;gap:8px;min-height:22px;margin-bottom:8px;color:inherit;font-size:13px;font-weight:700;letter-spacing:.02em}.widget-title i{width:3px;height:14px;border-radius:99px;background:var(--widget-line-color,#55c7ff);box-shadow:0 0 12px color-mix(in srgb,var(--widget-line-color,#55c7ff) 55%,transparent)}.widget-title span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.metrics-layout{flex:1;min-height:0;display:grid;grid-template-columns:minmax(110px,38%) minmax(0,1fr);gap:12px}.metrics-layout.list-only{display:block}.widget-chart{width:100%;height:100%;min-height:80px}.trend-chart{flex:1}.metric-list{min-height:0;display:grid;align-content:center;gap:3px;overflow:hidden}.list-only .metric-list{height:100%;align-content:start;gap:0}.metric-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px;padding:3px 0;border-bottom:1px solid rgba(175,214,239,.07);color:#91a7b9;font-size:11px}.list-only .metric-row{min-height:42px;padding:7px 2px;font-size:12px}.metric-row strong{color:#f1f8fd;font-size:13px}.list-only .metric-row strong{font-size:15px}.metric-empty{display:grid;place-items:center;min-height:100%;margin:0;color:#71899d;font-size:11px;text-align:center}
.alarm-list{flex:1;min-height:0;margin:0;padding:0;overflow:hidden;list-style:none}.alarm-list li{display:grid;grid-template-columns:25px minmax(0,1fr) auto;gap:8px;align-items:center;min-height:31px;border-bottom:1px solid rgba(174,214,240,.07);font-size:10px}.rank,.tag{display:grid;place-items:center;min-height:20px;padding:0 5px;border-radius:6px;color:#91bdd8;background:rgba(74,141,185,.12)}.rank.warning,.tag.warning{color:#ffd080;background:rgba(255,176,52,.12)}.rank.critical,.tag.critical{color:#ff8c88;background:rgba(255,94,89,.12)}.alarm-txt{min-width:0;overflow:hidden;color:#d0dfeb;text-overflow:ellipsis;white-space:nowrap}.alarm-txt small{margin-right:7px;color:#6f899d}.tag{font-size:8px;text-transform:uppercase}
.marquee-content-wrap{flex:1;min-height:0;overflow:hidden}.marquee-content{display:flex;align-items:center;width:max-content;height:100%;white-space:nowrap;animation:widgetMarquee linear infinite}.marquee-item{margin-right:42px;color:inherit;font-size:12px}.marquee-item.warning{color:#ffd080}.marquee-item.critical{color:#ff8c88}
.text-widget-body{flex:1;min-height:0;display:grid;align-content:center;gap:5px;overflow:hidden;color:inherit;line-height:1.5}.text-widget-body p{margin:0;white-space:pre-wrap}
.value-widget-body{flex:1;min-height:0;display:grid;align-content:center;gap:6px}.value-widget-body>span{color:#8ea7ba;font-size:12px}.value-widget-body strong{color:var(--widget-value-color);font-size:clamp(24px,3vw,48px);font-weight:800;line-height:1.05;text-shadow:0 0 20px color-mix(in srgb,var(--widget-value-color) 24%,transparent)}.value-widget-body strong small{margin-left:7px;color:#9fb3c3;font-size:.34em;font-weight:500}.value-widget-body em{color:#ffb05c;font-size:9px;font-style:normal}.value-widget-body.shape-tile strong{letter-spacing:.08em;font-family:Consolas,monospace}.value-widget-body.shape-plain{align-content:center;text-align:center}.value-widget-body.shape-gauge::before{content:"";position:absolute;right:14px;bottom:14px;width:56px;height:56px;border:7px solid rgba(91,184,237,.12);border-top-color:var(--widget-value-color);border-radius:50%}
.status-widget-body{flex:1;min-height:0;display:flex;align-items:center;gap:13px}.status-lamp{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:rgba(116,142,162,.1)}.status-lamp i{width:18px;height:18px;border-radius:50%;background:var(--widget-off-color);box-shadow:0 0 0 6px color-mix(in srgb,var(--widget-off-color) 12%,transparent),0 0 15px color-mix(in srgb,var(--widget-off-color) 30%,transparent)}.state-on .status-lamp i{background:var(--widget-on-color);box-shadow:0 0 0 6px color-mix(in srgb,var(--widget-on-color) 12%,transparent),0 0 18px color-mix(in srgb,var(--widget-on-color) 50%,transparent)}.state-unknown .status-lamp i{background:var(--widget-alarm-color)}.status-widget-body div{display:grid;gap:3px}.status-widget-body small{color:#829bae;font-size:10px}.status-widget-body strong{font-size:20px}.status-widget-body.shape-badge .status-lamp{width:24px;height:24px}.status-widget-body.shape-badge .status-lamp i{width:10px;height:10px}.status-widget-body.shape-switch .status-lamp{width:52px;height:26px;border-radius:99px;justify-content:start;padding:4px}.status-widget-body.shape-switch .status-lamp i{width:18px;height:18px;box-shadow:none;transition:.2s}.status-widget-body.shape-switch.state-on .status-lamp{justify-content:end;background:color-mix(in srgb,var(--widget-on-color) 22%,transparent)}
.device-list{flex:1;min-height:0;overflow:hidden}.device-list-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:9px;align-items:center;min-height:37px;border-bottom:1px solid rgba(174,214,240,.07)}.device-list-row>i{width:7px;height:7px;border-radius:50%;background:#45d797;box-shadow:0 0 9px rgba(69,215,151,.45)}.device-list-row.quality-bad>i{background:#75899a;box-shadow:none}.device-list-row.alarm>i{background:#ff625f;box-shadow:0 0 10px rgba(255,98,95,.55)}.device-list-row span{min-width:0}.device-list-row span strong,.device-list-row span small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.device-list-row span strong{font-size:10px}.device-list-row span small{margin-top:2px;color:#728ca1;font-size:8px}.device-list-row>b{color:#dcebf6;font-size:11px}.device-list-row>b small{color:#728ca1;font-size:8px}.device-list>p{display:grid;place-items:center;height:100%;margin:0;color:#71899d;font-size:10px}
.business-summary{flex:1;min-height:0;display:flex;flex-direction:column;gap:8px}.business-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;color:#b7d6e8;font-size:11px}.business-toolbar span{font-weight:700}.business-toolbar small{max-width:48%;overflow:hidden;color:#6f899d;text-overflow:ellipsis;white-space:nowrap;font-size:9px}.business-rows{min-height:0;overflow:hidden}.business-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;min-height:40px;padding:5px 7px;border-bottom:1px solid rgba(174,214,240,.07)}.business-row span{min-width:0}.business-row strong,.business-row small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.business-row strong{color:#e4f2fb;font-size:11px}.business-row small{margin-top:3px;color:#71899d;font-size:9px}.business-row b{color:#67d2ff;font-size:13px;font-weight:700}.business-empty{flex:1;display:grid;place-content:center;gap:8px;padding:12px;text-align:center;color:#8aa3b4}.business-empty strong{color:#b8d3e3;font-size:11px}.business-empty small{color:#6f899d;font-size:9px;line-height:1.5}
.image-widget{width:100%;height:100%;display:block}.image-placeholder,.unknown-widget,.container-placeholder{flex:1;display:grid;place-content:center;gap:5px;text-align:center;color:#71899d}.image-placeholder>span{font-size:30px;color:#61bce9}.image-placeholder strong,.unknown-widget strong{color:#b8d2e4}.image-placeholder small,.unknown-widget small,.container-placeholder small{font-size:9px}.container-placeholder span{width:58px;height:32px;border:1px dashed rgba(91,184,237,.35);border-radius:7px;justify-self:center}.unknown-widget{border:1px dashed rgba(100,164,207,.24);border-radius:8px}
.widget-animation-fadeIn{animation-name:widgetFadeIn;animation-fill-mode:both}.widget-animation-slideUp{animation-name:widgetSlideUp;animation-fill-mode:both}.widget-animation-pulse{animation-name:widgetPulse;animation-timing-function:ease-in-out}.widget-animation-breathe{animation-name:widgetBreathe;animation-timing-function:ease-in-out}.widget-animation-float{animation-name:widgetFloat;animation-timing-function:ease-in-out}.widget-animation-blink{animation-name:widgetBlink;animation-timing-function:steps(2,end)}
@keyframes widgetMarquee{to{transform:translateX(-50%)}}@keyframes widgetFadeIn{from{opacity:0}to{opacity:1}}@keyframes widgetSlideUp{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:translateY(0)}}@keyframes widgetPulse{50%{transform:scale(1.018)}}@keyframes widgetBreathe{50%{filter:brightness(1.14);box-shadow:0 0 30px rgba(63,182,255,.22)}}@keyframes widgetFloat{50%{transform:translateY(-5px)}}@keyframes widgetBlink{50%{opacity:.45}}@keyframes widgetSkeletonShimmer{0%{background-position:120% 0}100%{background-position:-120% 0}}
</style>
<style src="./hudWidgets.css"></style>
<style src="./hudModules.css"></style>
<style src="./widgetSurfaceSkin.css"></style>
