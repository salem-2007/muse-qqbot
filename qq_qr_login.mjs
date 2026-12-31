import { randomUUID } from 'node:crypto';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import { renderQrPng } from './qr_png.mjs';
import { privateStore, printResult } from './channel_common.mjs';

const store = privateStore();
let qrName = null;

const stop = startQrConnect({
  onQrDisplayed(url) {
    qrName = `qq-qr-${randomUUID()}.png`;
    store.write(qrName, renderQrPng(url));
    printResult('qq', 'awaiting_scan', { qrPath: store.path(qrName) });
  },
  onQrExpired() {
    printResult('qq', 'qr_expired_refreshing');
  },
  onSuccess(creds) {
    const first = creds?.[0];
    if (!first?.appId || !first?.appSecret) {
      console.error('ERROR: invalid_credentials');
      process.exitCode = 2;
      return;
    }
    store.write('qq.json', { appId: first.appId, appSecret: first.appSecret });
    if (qrName) store.remove(qrName);
    printResult('qq', 'confirmed', { credentialConfigured: true });
    process.exit(0);
  },
  onFailure(err) {
    console.error(`ERROR: ${err?.message ?? 'qr_login_failed'}`);
    process.exitCode = 2;
    process.exit(2);
  },
}, { displayQrCodeToConsole: false, source: 'muse' });

setTimeout(() => {
  stop();
  console.error('ERROR: qr_login_timeout');
  process.exit(2);
}, 300_000);
