import * as vscode from 'vscode';
import type { HltvEngine, VerificationNotice } from '../hltv/engine';
import { t } from '../i18n';

export function registerBrowserVerification(browser: HltvEngine): vscode.Disposable[] {
  let required: boolean | undefined;
  let noticeOpen = false;
  const verify = () => browser.verifyInteractive();

  function updateContext(): void {
    if (required !== browser.needsVerification) {
      required = browser.needsVerification;
      void vscode.commands.executeCommand('setContext', 'hltv.verificationRequired', required);
    }
  }

  async function showNotice(notice: VerificationNotice): Promise<void> {
    if (noticeOpen) {
      return;
    }
    noticeOpen = true;
    try {
      if (notice === 'no-display') {
        await vscode.window.showWarningMessage(t('cf.noDisplay'));
        return;
      }
      const action = t('cf.verifyNow');
      const choice = await vscode.window.showWarningMessage(
        t(notice === 'opening' ? 'cf.verifyPrompt' : 'cf.verifyAgain'), action,
      );
      if (choice === action && browser.needsVerification) {
        await verify();
      }
    } finally {
      noticeOpen = false;
    }
  }

  updateContext();
  return [
    vscode.commands.registerCommand('hltv.verifyCloudflare', verify),
    browser.onStatus((_status, _reason, notice) => {
      updateContext();
      if (notice) {
        void showNotice(notice).catch(() => undefined);
      }
    }),
  ];
}
