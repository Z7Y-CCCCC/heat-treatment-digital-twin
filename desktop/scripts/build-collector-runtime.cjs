'use strict';
const fs=require('node:fs'),path=require('node:path');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {prepareCollectorPlugin}=require('./prepare-collector-plugin.cjs');
const {prepareDependencyArchive}=require('./dependency-archive.cjs');
const {includeRuntimePath}=require('./prepare-mysql-runtime.cjs');
const {publishDirectory}=require('../directoryPublish.cjs');
const project=path.resolve(__dirname,'../..');
function sourceFingerprint(){
    const hash=crypto.createHash('sha256');
    const walk=(root,prefix='')=>{for(const entry of fs.readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
        const relative=prefix+entry.name,file=path.join(root,entry.name);
        if(/^(node_modules|data|uploads|scripts|assets)(\/|$)/.test(relative))continue;
        if(entry.isDirectory())walk(file,relative+'/');else if(entry.isFile()){hash.update(relative+'\0');hash.update(fs.readFileSync(file));}
    }};
    walk(path.join(project,'backend'));walk(path.join(project,'shared'));
    for (const file of ['desktop/安装采集服务.ps1','desktop/installer-process.ps1','desktop/collector-operations.ps1',
        'desktop/collector-plugin/Install-CollectorPlugin.ps1','desktop/scripts/prepare-collector-plugin.cjs']) {
        hash.update(file+'\0');hash.update(fs.readFileSync(path.join(project,file)));
    }
    hash.update('backend/scripts/generate-voice.ps1\0');
    hash.update(fs.readFileSync(path.join(project,'backend/scripts/generate-voice.ps1')));
    return hash.digest('hex');
}
async function buildCollectorRuntime({includeWorkspaceAssets=false}={}){
    for(const name of ['build-collector-service.cjs','build-collector-center.cjs']){
        const result=spawnSync(process.execPath,[path.join(__dirname,name)],{cwd:project,stdio:'inherit',windowsHide:true});
        if(result.status!==0)throw Error(`Independent collector build failed: ${name}`);
    }
    const fingerprint=sourceFingerprint(),stamp=`${process.pid}-${Date.now()}`,staging=path.join(project,`.collector-runtime.inputs.preparing-${stamp}`),input=path.join(staging,'inputs'),destination=path.join(project,`.collector-runtime.payload.preparing-${stamp}`);
    try {
    fs.mkdirSync(input,{recursive:true});
    for(const name of ['runtime','licensing','templates','prerequisites'])
        fs.cpSync(path.join(project,'desktop/resources',name),path.join(input,name),{recursive:true});
    await prepareDependencyArchive(
        path.join(project,'backend/node_modules'),
        path.join(project,'desktop/.cache/backend-dependencies-collector'),
        path.join(input,'backend-dependencies.tar'),
        undefined,
        { profile: 'full' }
    );
    const mysqlSource=path.join(project,'desktop/resources','mysql');
    fs.cpSync(mysqlSource,path.join(input,'mysql'),{recursive:true,filter:file=>includeRuntimePath(mysqlSource,file)});
    const templateFile=path.join(input,'templates','factory-template.db');
    const {APPLICATION_TABLES}=require(path.join(project,'backend/services/mysqlSeed.js'));
    const Database=require(path.join(project,'backend/node_modules/better-sqlite3'));
    const templateTables=(file)=>{
        const db=new Database(file,{readonly:true,fileMustExist:true});
        try { return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>r.name); }
        finally { db.close(); }
    };
    const existingTables=fs.existsSync(templateFile)?templateTables(templateFile):[];
    const schemaDrift=APPLICATION_TABLES.some(t=>!existingTables.includes(t))||existingTables.some(t=>!APPLICATION_TABLES.includes(t));
    if(schemaDrift){
        const freshDir=path.join(staging,'fresh-empty-template');
        fs.mkdirSync(freshDir,{recursive:true});
        const freshDb=path.join(freshDir,'factory.db');
        const initScript="const fs=require('node:fs'),path=require('node:path');const d=process.argv[1],f=process.argv[2];fs.writeFileSync(path.join(d,'database-config.json'),JSON.stringify({type:'sqlite',filename:f},null,2));const m=require('./backend/db/database.js');m.getDb().then(()=>m.closeDb());";
        const initRes=spawnSync(process.execPath,['-e',initScript,freshDir,freshDb],{
            cwd:project,windowsHide:true,stdio:'inherit',
            env:{...process.env,APP_DATA_DIR:freshDir,DB_TYPE:'sqlite',SQLITE_FILE:freshDb,APP_EMPTY_INSTALL:'1',DB_BACKUP_INTERVAL_MS:String(24*60*60*1000)}
        });
        if(initRes.status!==0)throw Error('Failed to build empty schema factory-template.db');
        const {copySqliteSnapshot}=require('./resource-preparation.cjs');
        await copySqliteSnapshot(freshDb,templateFile,Database);
        const refreshedTables=templateTables(templateFile);
        const missing=APPLICATION_TABLES.filter(t=>!refreshedTables.includes(t));
        const unknown=refreshedTables.filter(t=>!APPLICATION_TABLES.includes(t));
        if(missing.length||unknown.length)throw Error(`Empty template schema mismatch: missing=${missing.join(',')} unknown=${unknown.join(',')}`);
    }
    fs.cpSync(path.join(project,'backend'),path.join(input,'backend'),{recursive:true,filter:file=>{
        const relative=path.relative(path.join(project,'backend'),file).split(path.sep).join('/');
        if(/^(node_modules|data|uploads|scripts)(\/|$)/.test(relative)||/\.log$/.test(relative))return false;
        return includeWorkspaceAssets||!/^assets\/(models|motions)(\/|$)/.test(relative);
    }});
    fs.mkdirSync(path.join(input,'shared'));
    for(const name of fs.readdirSync(path.join(project,'shared'))) if(/\.(mjs|cjs)$/.test(name)||(includeWorkspaceAssets&&name==='motionPackages.json'))
        fs.copyFileSync(path.join(project,'shared',name),path.join(input,'shared',name));
    if(!includeWorkspaceAssets) fs.writeFileSync(path.join(input,'shared','motionPackages.json'),JSON.stringify({schemaVersion:1,models:{}}));
    prepareCollectorPlugin(input,destination,project);
    if(sourceFingerprint()!==fingerprint)throw Error('Backend/shared sources changed during collector staging; previous runtime retained, please rebuild');
    for(const name of ['frontend','native-client','ffmpeg','app.asar','electron.exe']) if(fs.existsSync(path.join(destination,'resources',name)))throw Error(`Collector must not include display resource ${name}`);
    const target=path.join(project,'collector-runtime');
    await publishDirectory(destination,target);
    console.log(`Independent collector runtime: ${target}`);
    return target;
    } finally {
        try { fs.rmSync(staging,{recursive:true,force:true}); } catch {}
    }
}
if(require.main===module)buildCollectorRuntime({includeWorkspaceAssets:process.argv.includes('--include-workspace-assets')}).catch(error=>{console.error(error);process.exitCode=1;});
module.exports={buildCollectorRuntime};
