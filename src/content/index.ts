import { CHANNEL_CONTENT, CHANNEL_INPAGE, type ExtRequest, type ExtResponse } from '../shared/messages';

const script = document.createElement('script');
script.src = chrome.runtime.getURL('inpage.js');
script.type = 'text/javascript';
script.async = false;
(document.head ?? document.documentElement).appendChild(script);
script.addEventListener('load', () => script.remove());

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { channel?: string; id?: number; request?: ExtRequest };
  if (data?.channel !== CHANNEL_INPAGE || typeof data.id !== 'number' || !data.request) return;

  chrome.runtime.sendMessage(data.request, (response: ExtResponse) => {
    const error = chrome.runtime.lastError;
    window.postMessage(
      {
        channel: CHANNEL_CONTENT,
        id: data.id,
        response: error ? { ok: false, error: error.message } : response,
      },
      '*',
    );
  });
});
