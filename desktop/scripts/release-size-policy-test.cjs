'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {includeRuntimePath}=require('./prepare-mysql-runtime.cjs');
const {compressionOptions}=require('../../tools/package-installer.cjs');
test('minimal MySQL excludes unused cloud/router/i18n bloat while keeping Unicode, English errors and InnoDB support',()=>{
  const source=path.resolve(os.tmpdir(),'mysql-source');
  for(const name of [
    'lib/mecab','lib/mecab/dic/ipadic_utf-8/sys.dic','lib/mecab/dic/ipadic_sjis/sys.dic',
    'lib/libmysql.dll','lib/libprotobuf.dll','lib/routing.dll',
    'lib/plugin/authentication_oci_client.dll','lib/plugin/authentication_kerberos_client.dll',
    'lib/plugin/authentication_webauthn_client.dll','lib/plugin/authentication_ldap_sasl_client.dll',
    'lib/plugin/authentication_openid_connect_client.dll','lib/plugin/group_replication.dll',
    'lib/plugin/libpluginmecab.dll','share/russian/errmsg.sys','share/japanese/errmsg.sys'
  ]) assert.equal(includeRuntimePath(source,path.join(source,name)),false,name);
  for(const name of [
    'share/charsets/Index.xml','share/charsets/utf8.xml','share/english/errmsg.sys',
    'lib/private/icuuc.dll','lib/plugin/ha_innodb.dll','lib/plugin/mysql_native_password.dll'
  ]) assert.equal(includeRuntimePath(source,path.join(source,name)),true,name);
});
test('production main container uses native 7z/BCJ2 and preserves every extracted byte',t=>{
  assert.equal(require('../package.json').build.nsis.useZip,false);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'release-7z-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const bytes=Buffer.from('Unicode 天津 日本語 🏭 compression fixture\n'.repeat(1000));
  fs.writeFileSync(path.join(root,'input.txt'),bytes);
  const options=compressionOptions('3');
  assert.equal(options.env.ELECTRON_BUILDER_7Z_FILTER,'BCJ2');
  const module=require.resolve('../node_modules/app-builder-lib/out/targets/archive.js');
  const args=JSON.parse(execFileSync(process.execPath,['-e',`console.log(JSON.stringify(require(${JSON.stringify(module)}).compute7zCompressArgs('7z',{compression:'normal'})))`],{env:options.env,windowsHide:true,encoding:'utf8'}));
  const archive=path.join(root,'app.7z'),seven=require('7zip-bin').path7za;
  execFileSync(seven,[...args,archive,'input.txt'],{cwd:root,windowsHide:true,stdio:'pipe'});
  assert.deepEqual(execFileSync(seven,['x','-so',archive,'input.txt'],{windowsHide:true}),bytes);
  assert.equal(compressionOptions('0').env.ELECTRON_BUILDER_7Z_FILTER,undefined);
});
test('private MySQL port ranges reject invalid values before writing any fixture data',async()=>{
  const {MysqlRuntime}=require('../mysqlRuntime.cjs');
  for(const port of [0,1023,65487,'33107',NaN])await assert.rejects(new MysqlRuntime({preferredPort:port}).start(),/Invalid private MySQL preferred port/);
  assert.equal(compressionOptions('1').env.ELECTRON_BUILDER_7Z_FILTER,undefined,'low-cost default must not enable the slow BCJ2 profile');
});

test('normal builds and repacks automatically share measured fast compression defaults',()=>{
 const policy=require('./release-compression-policy.cjs');
 assert.equal(policy.DEFAULT_MAIN_LEVEL,'2');
 for(const [cpu,threads] of [[1,1],[2,2],[8,8],[32,8]])assert.deepEqual(policy.collectorCompressionArgs(cpu),['-mx=3',`-mmt=${threads}`]);
 assert.equal(compressionOptions(policy.DEFAULT_MAIN_LEVEL).env.ELECTRON_BUILDER_7Z_FILTER,undefined,'do not enable BCJ2 at the measured default');
 const build=fs.readFileSync(path.resolve(__dirname,'../../生成安装包.ps1'),'utf8');
 assert.match(build,/DEFAULT_MAIN_LEVEL.*release-compression-policy\.cjs/);
 const repack=fs.readFileSync(path.resolve(__dirname,'../../tools/installer-repack.cjs'),'utf8');
 assert.match(repack,/release-compression-policy\.cjs.*DEFAULT_MAIN_LEVEL/);
 assert.doesNotMatch(repack,/manifest\.compressionLevel \|\| '1'/,'an old package must not silently restore obsolete defaults');
});
