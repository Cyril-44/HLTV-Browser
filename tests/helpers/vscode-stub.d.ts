/**
 * What tests/helpers/vscode-stub.cjs adds to the 'vscode' module beyond the
 * real API, so the tests that drive the stand-in's panels type-check: every
 * panel ever created, and the two test handles of a panel's webview.
 */
import * as vscode from 'vscode';

declare module 'vscode' {
  interface Webview {
    /** every message the host posted to the webview, in order (tests that need the shape cast it) */
    __posted: any[];
    /** a message arriving from the webview side (button click, ready…) */
    __send(message: unknown): void;
  }

  // `window` is a namespace in the typings: its merged members are what the stand-in adds
  export namespace window {
    /** every panel ever created, in order — tests drive them from here */
    export const __panels: vscode.WebviewPanel[];
  }
}
