/**
 * Minimal stand-in for the 'vscode' module so extension code runs under plain
 * Node in tests. Preloaded by tests/run.cjs through Module._load. The same
 * object instance is handed to every importer, so a test can reconfigure it
 * in place (e.g. `vscode.env.language = 'en'`).
 */
const vscode = {
  ColorThemeKind: { Light: 1, HighContrastLight: 2, Dark: 3, HighContrast: 4 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },

  EventEmitter: class EventEmitter {
    constructor() {
      this.listeners = new Set();
      this.event = (listener) => {
        this.listeners.add(listener);
        return {
          dispose: () => {
            this.listeners.delete(listener);
          },
        };
      };
    }
    fire(value) {
      for (const l of [...this.listeners]) {
        l(value);
      }
    }
    dispose() {
      this.listeners.clear();
    }
  },

  TreeItem: class TreeItem {
    constructor(label, collapsibleState = 0) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  ThemeIcon: class ThemeIcon {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
  },
  ThemeColor: class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  },

  Uri: {
    parse: (value) => ({ toString: () => value, fsPath: value, scheme: value.split(':')[0] || '' }),
    file: (p) => ({ toString: () => 'file://' + p, fsPath: p, scheme: 'file' }),
  },

  env: {
    language: 'zh-cn',
    openExternal: async () => true,
  },

  window: {
    activeColorTheme: { kind: 3 },
    onDidChangeActiveColorTheme: () => ({ dispose() {} }),
    showErrorMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    withProgress: (_opts, task) => Promise.resolve(task({ report: () => undefined })),
    /** Every panel ever created, in order — tests drive them from here. */
    __panels: [],
    createWebviewPanel: (viewType, title, _column, options) => {
      const panel = createFakePanel(viewType, title, options);
      vscode.window.__panels.push(panel);
      return panel;
    },
  },

  commands: {
    __registered: new Map(),
    registerCommand: (id, cb) => {
      vscode.commands.__registered.set(id, cb);
      return {
        dispose: () => {
          vscode.commands.__registered.delete(id);
        },
      };
    },
    registerTreeDataProvider: () => ({ dispose() {} }),
    executeCommand: async (id, ...args) => vscode.commands.__registered.get(id)?.(...args),
  },

  workspace: {
    /** Settings the tests want to simulate, e.g. { browserPath: '/x/chrome' }. */
    __configuration: {},
    getConfiguration: () => ({
      get: (key, defaultValue) =>
        key in vscode.workspace.__configuration ? vscode.workspace.__configuration[key] : defaultValue,
      update: async (key, value) => {
        vscode.workspace.__configuration[key] = value;
      },
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
};

/** A webview panel that keeps its html and records the messages going both ways. */
function createFakePanel(viewType, title, options) {
  const posted = [];
  const messageListeners = new Set();
  const disposeListeners = new Set();
  const panel = {
    viewType,
    title,
    options,
    viewColumn: -1,
    active: true,
    visible: true,
    webview: {
      cspSource: 'https://test.vscode-cdn.net',
      html: '',
      onDidReceiveMessage: (cb) => {
        messageListeners.add(cb);
        return {
          dispose: () => {
            messageListeners.delete(cb);
          },
        };
      },
      postMessage: async (msg) => {
        posted.push(msg);
        return true;
      },
      asWebviewUri: (uri) => ({
        toString: () => 'https://test.vscode-cdn.net/' + String(uri.fsPath ?? uri).replace(/^\/+/, ''),
      }),
      /** every message the host posted to the webview, in order */
      __posted: posted,
      /** test helper: a message arriving from the webview side (button click, ready…) */
      __send: (msg) => {
        for (const cb of [...messageListeners]) {
          cb(msg);
        }
      },
    },
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: (cb) => {
      disposeListeners.add(cb);
      return {
        dispose: () => {
          disposeListeners.delete(cb);
        },
      };
    },
    reveal: () => undefined,
    dispose: () => {
      panel.active = false;
      panel.visible = false;
      for (const cb of [...disposeListeners]) {
        cb();
      }
    },
  };
  return panel;
}

const Module = require('node:module');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') {
    return vscode;
  }
  return origLoad.call(this, request, ...rest);
};
