import { discoverCreatorFromDocument, isSafeCreatorDiscovery, type CreatorDiscovery } from '../shared/creatorDiscovery';
import { CHANNEL_CONTENT, CHANNEL_INPAGE, type ExtRequest, type ExtResponse } from '../shared/messages';

const script = document.createElement('script');
script.src = chrome.runtime.getURL('inpage.js');
script.type = 'text/javascript';
script.async = false;
(document.head ?? document.documentElement).appendChild(script);
script.addEventListener('load', () => script.remove());

let lastDiscovery: CreatorDiscovery | null = null;

function scanCreatorPage(): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const discovered = discoverCreatorFromDocument(document);
  lastDiscovery = discovered && isSafeCreatorDiscovery(discovered) ? discovered : null;
}

function scheduleScan(): void {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanCreatorPage, { once: true });
  } else {
    scanCreatorPage();
  }
  window.addEventListener('load', scanCreatorPage, { once: true });
}

scheduleScan();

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

chrome.runtime.onMessage.addListener((message: ExtRequest, _sender, sendResponse) => {
  if (message?.type !== 'GET_CREATOR_DISCOVERY') return;
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      scanCreatorPage();
      sendResponse({ ok: true, data: lastDiscovery } satisfies ExtResponse);
    }, { once: true });
    return true;
  }
  scanCreatorPage();
  sendResponse({ ok: true, data: lastDiscovery } satisfies ExtResponse);
  return true;
});
