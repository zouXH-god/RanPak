// Run with Electron without ELECTRON_RUN_AS_NODE. Uses isolated UI data and never launches real apps.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { pathToFileURL } = require('url');
const output = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-quick-apps-ui-'));
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app" style="height:100vh"></div><script type="module">
import {createApp} from 'vue';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import '/src/index.css';
const apps = [{id:'one',name:'记事本',icon:''},{id:'two',name:'这是一个非常长的中文应用名称用于检查列表换行和按钮布局',icon:''}];
const state = {connected:true, selfDeviceId:'self', devices:[{deviceId:'pc',name:'测试电脑',platform:'windows',online:true,capabilities:{quickApps:true}}],quickApps:apps,fileTransfers:[],transferHistory:[]};
let listener; const result=()=>({ok:true,data:JSON.parse(JSON.stringify(state))});
window.launched=[];
window.electronAPI={remoteControl:{getState:async()=>result(),refresh:async()=>result(),onState:fn=>{listener=fn;return()=>{}},
openSession:async()=>{state.devices[0].session={status:'connected',route:'relay'};return result()},closeSession:async()=>result(),
command:async(id,cmd,args)=>{if(cmd==='apps.list'){state.devices[0].quickApps=apps;state.devices[0].quickAppsLoaded=true;queueMicrotask(()=>listener(result().data))}if(cmd==='apps.launch')window.launched.push(args.id);return{ok:true,data:{id:'test'}}},
addQuickApps:async()=>result(),syncQuickApps:async()=>result(),removeQuickApp:async(id)=>{state.quickApps=state.quickApps.filter(a=>a.id!==id);return result()}}};
const {default:RemoteControl}=await import('/src/pages/RemoteControl.vue');
createApp(RemoteControl).use(ElementPlus).component('router-link',{template:'<span><slot/></span>'}).mount('#app');
window.ready=true;
</script></body></html>`;
(async () => {
  await app.whenReady();
  process.chdir(path.resolve(__dirname, '../../web'));
  const { createServer } = await import(pathToFileURL(path.resolve(__dirname, '../../web/node_modules/vite/dist/node/index.js')).href);
  const server = await createServer({ root: path.resolve(__dirname, '../../web'), server: { host: '127.0.0.1', port: 0 }, plugins: [{ name: 'quick-apps-review', configureServer(vite) {
    vite.middlewares.use('/__quick-apps-review', async (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(await vite.transformIndexHtml('/__quick-apps-review', html));
    });
  } }] });
  let win;
  try {
    await server.listen();
    win = new BrowserWindow({ width: 1280, height: 900, show: false, webPreferences: { contextIsolation: true } });
    await win.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/__quick-apps-review`);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await win.webContents.executeJavaScript('Boolean(window.ready)')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(await win.webContents.executeJavaScript('Boolean(window.ready)'), 'Vue UI mounted');
    for (const width of [1280, 390]) {
      win.setSize(width, 900);
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(path.join(output, `local-${width}.png`), (await win.webContents.capturePage()).toPNG());
    }
    win.setSize(1280, 900);
    await win.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('连接控制')).click()`);
    await new Promise(resolve => setTimeout(resolve, 350));
    await win.webContents.executeJavaScript(`document.querySelector('button[title="启动 记事本"]').click()`);
    assert.equal(await win.webContents.executeJavaScript('window.launched[0]'), 'one');
    for (const width of [1280, 390]) {
      win.setSize(width, 900);
      await win.webContents.executeJavaScript(`document.querySelector('button[title="启动 记事本"]').scrollIntoView({block:'center'})`);
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(path.join(output, `remote-${width}.png`), (await win.webContents.capturePage()).toPNG());
    }
    console.log(`Quick apps UI passed; screenshots: ${output}`);
  } finally { win?.destroy(); await server.close(); app.quit(); }
})().catch(error => { console.error(error); app.exit(1); });
