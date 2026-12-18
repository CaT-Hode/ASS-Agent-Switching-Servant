const path=require('node:path'), {spawn}=require('node:child_process');
const { withLoopbackBypass } = require('./loopback.cjs');
function launchCodexDesktop(executable, options, spawnProcess=spawn) {
  const allowedKeys = new Set(['CODEX_APP_SERVER_CHATGPT_BASE_URL', 'CODEX_API_BASE_URL', 'CODEX_CA_CERTIFICATE', 'NODE_EXTRA_CA_CERTS']);
  const envKeys = Object.keys(options?.env || {});
  if (!path.isAbsolute(executable) || path.basename(executable).toLowerCase() !== 'chatgpt.exe' ||
      !/^--ignore-certificate-errors-spki-list=[A-Za-z0-9+/]{43}=$/.test(options?.args?.[0] || '') || options.args.length!==1 ||
      !envKeys.includes('CODEX_APP_SERVER_CHATGPT_BASE_URL') || !envKeys.includes('CODEX_CA_CERTIFICATE') ||
      envKeys.some((k) => !allowedKeys.has(k)))
    throw Error('无效的 Codex 专用 HTTPS 启动配置');
  const base=new URL(options.env.CODEX_APP_SERVER_CHATGPT_BASE_URL);
  if (base.protocol!=='https:' || !['127.0.0.1', 'localhost'].includes(base.hostname) || !base.port || base.pathname!=='/backend-api/' ||
      base.username || base.password || base.search || base.hash ||
      options.env.CODEX_APP_SERVER_CHATGPT_BASE_URL!==base.href || !path.isAbsolute(options.env.CODEX_CA_CERTIFICATE))
    throw Error('Codex 官方服务启动地址不属于本机 HTTPS');
  if (options.env.CODEX_API_BASE_URL !== undefined) {
    const apiBase = new URL(options.env.CODEX_API_BASE_URL);
    if (apiBase.origin !== base.origin || !/^\/backend-api\/?$/.test(apiBase.pathname) ||
        apiBase.username || apiBase.password || apiBase.search || apiBase.hash)
      throw Error('Codex 官方服务启动地址不属于本机 HTTPS');
  }
  if (options.env.NODE_EXTRA_CA_CERTS !== undefined && options.env.NODE_EXTRA_CA_CERTS !== options.env.CODEX_CA_CERTIFICATE)
    throw Error('无效的 Codex 专用 HTTPS 启动配置');
  return new Promise((resolve,reject)=>{
    const env=withLoopbackBypass({...process.env,...options.env});
    delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_TLS_REJECT_UNAUTHORIZED;
    const child=spawnProcess(executable,options.args,{env,cwd:path.dirname(executable),stdio:'ignore',detached:true,windowsHide:false});
    child.once('error',()=>reject(Error('Codex 桌面端启动失败，请检查安装入口')));
    child.once('spawn',()=>{child.unref();resolve({launched:true});});
  });
}

// Opening the installed primary also activates its existing single-instance
// window. Never terminate tasks or rewrite a login to prepare an optional relay.
async function openCodexDesktop({desktop,rediscover,workspaceOptions,openNative,accountless=false,launchDesktop=launchCodexDesktop}) {
  let executable=desktop();
  if(!executable) { await rediscover(); executable=desktop(); }
  if(!executable) throw Error('未找到 Codex 桌面主程序 ChatGPT.exe，请重新自动识别或选择安装目录');
  if(!path.isAbsolute(executable)||path.basename(executable).toLowerCase()!=='chatgpt.exe')
    throw Error('Codex 桌面入口不是 ChatGPT.exe，未使用更新跳板或命令行程序启动');
  const native = async message => {
    const error=await openNative(executable);
    if(error) throw Error('无法打开 Codex 桌面客户端，请检查安装文件');
    return {ok:true,message};
  };
  let options = null;
  if (typeof workspaceOptions === 'function') {
    try { options = await workspaceOptions(); } catch { options = null; }
  }
  if (options) {
    await launchDesktop(executable, options);
    return { ok: true, message: '已通过 ASS 打开 Codex 桌面端。' };
  }
  return native(accountless
    ? '已打开 Codex 桌面端。若已有窗口仍使用旧配置，请结束任务后通过接入菜单重启。'
    : '已打开 Codex 桌面端。');
}
module.exports={launchCodexDesktop,openCodexDesktop};
