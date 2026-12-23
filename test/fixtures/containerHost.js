// Codex 26.1212.42035 initializer, unchanged; metadata method shortened.
class Host{
webviewMetaTags(){return '<meta name="stock" content="preserved">'}
async initializeWebview(t){let{webview:r,onDidDispose:n}=t,o="onDidChangeVisibility"in t,i=gt.Uri.joinPath(this.extensionUri,"webview");r.options={enableScripts:!0,enableCommandUris:!1,localResourceRoots:[i]};let s=new ej(l=>{this.logger.error("Webview renderer did not become ready",{safe:{stage:"renderer",reason:"renderer_ready_timeout",role:o?"sidebar":"panel",extensionVersion:this.extensionVersion,...l},sensitive:{}}),r.html=`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none';" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Codex could not start</title>
  </head>
  <body>
    <h1>Codex could not start</h1>
    <p>The extension could not start its user interface.</p>
  </body>
</html>`,gt.window.showErrorMessage("Codex could not start its user interface.")});this.registerClientCoordinationForWebview(t,s),this.workerBusMessageHandler.registerWebview(r);let a=r.onDidReceiveMessage(l=>{if(s.markMessageReceived(),l.type==="chunked-message-ack"){let u=lMr.safeParse(l);if(!u.success)return;this.chunkedMessageSender.acknowledge(r,u.data.transferId,u.data.sequence);return}if(l.type==="ready"){if(o){if(this.readySidebarViews.add(t),this.sidebarView===t&&(this.sidebarWebviewReady=!0),this.pendingImplementTodo&&(this.postMessageToWebview(r,{type:"implement-todo",...this.pendingImplementTodo}),this.pendingImplementTodo=null),this.pendingContextFiles.length>0){for(let c of this.pendingContextFiles)this.postMessageToWebview(r,c);this.pendingContextFiles=[]}if(this.pendingNavigationRoutes.length>0){for(let{path:c,state:d}of this.pendingNavigationRoutes)this.postMessageToWebview(r,{type:"navigate-to-route",path:c,state:d});this.pendingNavigationRoutes=[]}if(this.pendingSidebarMessages.length>0){for(let c of this.pendingSidebarMessages)this.postMessageToWebview(r,c);this.pendingSidebarMessages=[]}}let u=this.getChatFontSettings();this.sendChatFontSettings(r,u),this.postMessageToWebview(r,{...lE("local","stdio",this.codexMcpConnection.getAppServerVersion(),null),isSnapshot:!0}),this.sendCustomPrompts(r),this.sendPersistedAtomState(r),this.postMessageToWebview(r,{type:"request-user-input-auto-resolution-snapshot",hostId:"local",pendingRequests:this.codexMcpConnection.getRequestUserInputAutoResolutionSnapshot()}),o||this.onPanelReady(t),this.fatalError&&this.postMessageToWebview(r,{type:"codex-app-server-fatal-error",hostId:"local",errorMessage:this.fatalError.message,cliErrorMessage:this.mostRecentErrorLog})}this.handleMessage(r,l)});this.subscriptions.push(a,n(()=>{s.dispose(),this.chunkedMessageSender.dispose(r)})),r.html=await XH(this.extensionUri,r,this.webviewMetaTags(r)),s.start()}
}
module.exports=Host;
