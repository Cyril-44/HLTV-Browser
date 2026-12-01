/** A browser's launch selector and the persistent profile assigned to it. */
export interface BrowserLaunchChoice {
  key: string;
  label: string;
  profile: string;
  executablePath?: string;
  channel?: 'chrome' | 'msedge';
}

function profileName(browser: string, executablePath: string): string {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(executablePath) ?? /chromium-(\d+)/.exec(executablePath);
  return version ? `${browser}-${version[1]}` : browser;
}

export function browserLaunchChoices(configuredPath: string, chromiumPath: string): BrowserLaunchChoice[] {
  const choices: BrowserLaunchChoice[] = [];
  const executablePath = configuredPath.trim();
  if (executablePath) {
    choices.push({
      key: `path:${executablePath}`,
      label: `configured browser (${executablePath})`,
      profile: profileName('configured', executablePath),
      executablePath,
    });
  }
  choices.push(
    { key: 'channel:chrome', label: 'Google Chrome', profile: 'google-chrome', channel: 'chrome' },
    { key: 'channel:msedge', label: 'Microsoft Edge', profile: 'microsoft-edge', channel: 'msedge' },
    { key: `managed:${chromiumPath}`, label: 'Chromium (Playwright-managed)', profile: profileName('chromium', chromiumPath) },
  );
  return choices;
}
