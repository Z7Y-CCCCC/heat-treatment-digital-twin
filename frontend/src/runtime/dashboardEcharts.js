import { use } from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import {
  LineChart, BarChart, PieChart, GaugeChart, ScatterChart, RadarChart,
  HeatmapChart, FunnelChart, CandlestickChart, BoxplotChart
} from 'echarts/charts'
import {
  GridComponent, TooltipComponent, AxisPointerComponent, LegendComponent, VisualMapComponent, MarkPointComponent
} from 'echarts/components'
import { LabelLayout, LegacyGridContainLabel } from 'echarts/features'

// Also used by older saved dashboards. The designer picker is only a subset
// of the series supported by WidgetRenderer and extendedChartOption.
use([
  CanvasRenderer, LineChart, BarChart, PieChart, GaugeChart, ScatterChart,
  RadarChart, HeatmapChart, FunnelChart, CandlestickChart, BoxplotChart,
  GridComponent, TooltipComponent, AxisPointerComponent, LegendComponent,
  VisualMapComponent, MarkPointComponent, LabelLayout, LegacyGridContainLabel
])

export { init } from 'echarts/core'
