import test from 'node:test'
import assert from 'node:assert/strict'
import { reactive, effect } from 'vue'
import { createPointValueIndex } from '../src/runtime/pointValueIndex.js'
test('point cache preserves the frame source on a stable record when switching modes', () => {
 const index=createPointValueIndex(),points=[{id:1,name:'temp'}]
 const sample=mode=>index.update([{id:'A',points,quality:'good',frame:{furnace_id:'A',sourceMode:mode,
   timestamp:10000,analog:{temp:8},pointMeta:{'analog.temp':{id:1,timestamp:10000}}}}],10000)[1]
 const record=sample('simulation')
 assert.equal(record.sourceMode,'simulation')
 assert.equal(sample('integrated_plc'),record)
 assert.equal(record.sourceMode,'integrated_plc')
})
test('wire copies and later sibling frames cannot extend the same sample lifetime',()=>{
 const index=createPointValueIndex(), points=[{id:1,name:'temp'}]
 const sample={furnace_id:'A',sourceMode:'integrated_plc',timestamp:10000,analog:{temp:777},
   quality:{analog:{temp:'good'}},pointMeta:{'analog.temp':{id:1,timestamp:10000,expiresAt:16000}}}
 const receive=(frame,now)=>index.update([{id:'A',points,frame}],now)[1]
 assert.equal(receive(sample,90000).value,777)
 index.expire(97000)
 assert.equal(receive(JSON.parse(JSON.stringify(sample)),98000).value,null)
 assert.equal(receive({...sample,timestamp:11000},99000).value,null)
 assert.equal(receive({...sample,timestamp:12000,pointMeta:{'analog.temp':{id:1,timestamp:12000,expiresAt:18000}}},100000).value,777)
})
test('PLC lifetime comes from its own worker sample, not another scan or a reconfigured alias',()=>{
 const index=createPointValueIndex(), now=Date.now()
 const frame={sourceMode:'integrated_plc',furnace_id:'A',timestamp:now,analog:{temp:820,motor:false},quality:{analog:{temp:'good',motor:'good'}},
   pointMeta:{'analog.temp':{id:1,configuredTag:'old',timestamp:now-3000,expiresAt:now+3000},'analog.motor':{id:2,timestamp:now,expiresAt:now+6000}}}
 const points=[{id:1,name:'temp',plc_tag:'old'},{id:2,name:'motor'},{id:3,name:'temp'}]
 const records=index.update([{id:'A',frame,points}], now)
 assert.equal(records[1].lastReadAt,now-3000)
 assert.equal(records[3].value,null)
 index.expire(now+3000)
 assert.equal(records[1].value,820)
 index.expire(now+3001)
 assert.equal(records[1].quality,'stale')
 assert.equal(records[1].value,null)
 assert.equal(records[2].value,false)
 index.update([{id:'A',frame,points:[{...points[0],plc_tag:'new'}]}], now)
 assert.equal(records[1].quality,'bad')
 assert.equal(records[1].value,null)
})
test('clock skew, legacy frames without expiresAt and same-ID configVersion mutations are handled deterministically',()=>{
 const collectorNow = 1700000000000
 for (const skewMs of [60000, -60000]) {
   const index = createPointValueIndex()
   const localNow = collectorNow + skewMs
   const basePoint = { id: 10, name: 'temp', category: 'analog', plc_tag: 'DB1,INT0', data_type: 'INT', scale: 0.00001, offset: 0, expression: 'x + 1', sample_interval_ms: 1000, config_version: 'v-scale-0.00001' }
   const frame = {
     sourceMode: 'integrated_plc', furnace_id: 'A', timestamp: collectorNow,
     analog: { temp: 820 }, quality: { analog: { temp: 'good' } },
     pointMeta: { 'analog.temp': { id: 10, configuredTag: 'DB1,INT0', configVersion: 'v-scale-0.00001', timestamp: collectorNow - 2000, expiresAt: collectorNow + 4000 } }
   }
   const records = index.update([{ id: 'A', frame, points: [basePoint] }], localNow)
   assert.equal(records[10].quality, 'good', `skew=${skewMs}ms must not immediately expire a fresh sample`)
   assert.equal(records[10].value, 820)
   index.expire(localNow + 4000)
   assert.equal(records[10].quality, 'good')
   index.expire(localNow + 4001)
   assert.equal(records[10].quality, 'stale')
   assert.equal(records[10].value, null)
   // Re-evaluating the same cached frame later must not renew its original receipt time.
   index.update([{ id: 'A', frame, points: [basePoint], quality: 'stale' }], localNow + 5000)
   assert.equal(records[10].quality, 'stale')
   assert.equal(records[10].value, null)
   // Backend config_version change for the same ID and plc_tag must reject pre-edit readings.
   index.update([{ id: 'A', frame, points: [{ ...basePoint, scale: 1, config_version: 'v-scale-1' }] }], localNow)
   assert.equal(records[10].quality, 'bad')
   assert.equal(records[10].value, null)
 }
 // Legacy collector frames without expiresAt still expire locally during stream silence.
 const legacyIndex = createPointValueIndex()
 const legacyPoint = { id: 11, name: 'temp', category: 'analog', sample_interval_ms: 1000 }
 const legacyFrame = {
   sourceMode: 'integrated_plc', furnace_id: 'A', timestamp: collectorNow,
   analog: { temp: 700 }, quality: { analog: { temp: 'good' } },
   pointMeta: { 'analog.temp': { id: 11, timestamp: collectorNow - 1000 } }
 }
 const legacyRecords = legacyIndex.update([{ id: 'A', frame: legacyFrame, points: [legacyPoint] }], collectorNow + 30000)
 assert.equal(legacyRecords[11].quality, 'good')
 legacyIndex.expire(collectorNow + 30000 + 5000)
 assert.equal(legacyRecords[11].quality, 'good')
 legacyIndex.expire(collectorNow + 30000 + 5001)
 assert.equal(legacyRecords[11].quality, 'stale')
 assert.equal(legacyRecords[11].value, null)
})
test('unrelated scans retain point prop identity and do not invalidate another Vue card',()=>{
 const index=createPointValueIndex(reactive),a={id:'a',points:[{id:1,name:'x'}],frame:{analog:{x:10},timestamp:1}},b={id:'b',points:[{id:2,name:'y'}],frame:{analog:{y:20},timestamp:1}}
 index.update([a,b]);const root=index.records,original=root['b:2'];let renders=0,last
 effect(()=>{last=index.records['b:2'].value;renders++})
 for(let i=0;i<100;i++)index.update([{...a,frame:{analog:{x:i},timestamp:i+2}},b])
 assert.equal(index.records,root);assert.equal(root['b:2'],original);assert.equal(renders,1);assert.equal(last,20);assert.equal(index.pointVisits,102)
 index.update([a,{...b,frame:{analog:{y:21},timestamp:50}}]);assert.equal(last,21);assert.equal(renders,2)
})
test('same-valued fresh reads advance source metadata without rerendering scalar values; quality and source loss remain immediate',()=>{
 const index=createPointValueIndex(reactive),row={id:'cart',points:[{id:4,name:'present',category:'mechanisms'}],quality:'good'}
 index.update([{...row,frame:{mechanisms:{present:false},timestamp:1}}]);let values=0,qualities=0
 effect(()=>{index.records[4].value;values++});effect(()=>{index.records[4].quality;qualities++})
 index.update([{...row,frame:{mechanisms:{present:false},timestamp:2}}]);assert.equal(values,1);assert.equal(index.records[4].lastReadAt,2)
 index.update([{...row,frame:{mechanisms:{present:true},quality:{mechanisms:{present:'stale'}},pointMeta:{'mechanisms.present':{lastReadAt:123}},timestamp:3}}]);assert.equal(index.records[4].lastReadAt,123);assert.equal(values,2);assert.equal(qualities,2)
 index.update([{...row,frame:null,quality:'bad'}]);assert.equal(index.records[4].value,undefined);assert.equal(index.records[4].quality,'bad');assert.equal(index.records[4].lastReadAt,null)
})
test('definition, factory and device removal discard old aliases rather than retaining foreign data',()=>{
 const index=createPointValueIndex(),row={id:'a',points:[{id:1,name:'old'}],revision:'old',frame:{analog:{old:9}}}
 index.update([row]);index.update([{...row,revision:'new',points:[{id:2,value_role:'new'}],frame:{analog:{new:10}}}])
 assert.equal(index.records[1],undefined);assert.equal(index.records['a:1'],undefined);assert.equal(index.records[2].value,10)
 index.update([]);assert.deepEqual(index.records,{})
})
