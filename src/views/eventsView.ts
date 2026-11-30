import * as vscode from 'vscode';
import * as api from '../hltv/api';
import { EventSummary, Match, ResultMatch, TeamRef } from '../hltv/types';
import { ResultNode, loadMoreItem } from './resultsView';
import { MatchNode, sortMatches } from './common';
import { scorebot, ScorebotListener } from '../hltv/scorebot';
import { errorItem } from './matchesView';

/** The command of an event's "load more results…" row: `EventsView.loadMoreResults(event)`. */
const LOAD_MORE_EVENT_RESULTS = 'hltv.loadMoreEventResults';

/** Source of an event's results, one page by offset; injectable like the other loaders. */
type EventResultsLoader = (eventId: number, offset: number) => Promise<ResultMatch[]>;

/** What became of a load: its rows, or the error. */
type Loaded<T> = { rows: T } | { error: unknown };

const rows = <T>(list: T): Loaded<T> => ({ rows: list });
const failed = (error: unknown): Loaded<never> => ({ error });

/** A team the page does not name yet — a future Swiss or bracket round ("TBD", "?"). */
function isUnknownTeam(name: string): boolean {
  return !name || name === '?' || /^tbd$/i.test(name.trim());
}

/** The row as the event lists it: a team that is not known yet reads "TBD", not "?". */
function asDisplayed(match: Match): Match {
  const named = (team: TeamRef): TeamRef => (isUnknownTeam(team.name) ? { ...team, name: 'TBD' } : team);
  const team1 = named(match.team1);
  const team2 = named(match.team2);
  return team1 === match.team1 && team2 === match.team2 ? match : { ...match, team1, team2 };
}

export class EventNode extends vscode.TreeItem {
  public children: (MatchNode | ResultNode | vscode.TreeItem)[] | null = null;
  /** every results page loaded so far, in order; the next page starts at its length */
  public results: ResultNode[] = [];
  /** a page came back shorter than a full one: there is no page behind it */
  public resultsComplete = false;

  constructor(public event: EventSummary) {
    super(event.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = 'hltv-event';
    const bits: string[] = [];
    if (event.ongoing) {
      bits.push('● LIVE');
    }
    if (event.dateText) {
      bits.push(event.dateText);
    }
    if (event.prize) {
      bits.push(event.prize);
    }
    if (event.location) {
      bits.push(event.location);
    }
    if (event.type) {
      bits.push(event.type);
    }
    this.description = bits.join(' · ');
    this.iconPath = event.ongoing
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.red'))
      : new vscode.ThemeIcon(event.big ? 'trophy' : 'list-unordered');
  }
}

export class EventsView implements vscode.TreeDataProvider<EventNode | MatchNode | ResultNode | vscode.TreeItem>, vscode.Disposable {
  private _onDidChangeTreeData = new vscode.EventEmitter<EventNode | MatchNode | ResultNode | vscode.TreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event as vscode.Event<EventNode | MatchNode | ResultNode | vscode.TreeItem | undefined | void>;

  /** live ids asked for by the last children of each event node */
  private liveIds = new Map<EventNode, Set<number>>();
  /** ids actually held (the union of the above): the shared socket counts each of them once */
  private held = new Set<number>();
  /** the live card of each held id, re-rendered on a score or connection change */
  private liveNodes = new Map<number, MatchNode>();
  /** event nodes of the latest root list: only they may hold subscriptions */
  private eventNodes = new Set<EventNode>();
  /** the results page request in flight of each event node */
  private resultsFlights = new WeakMap<EventNode, Promise<ResultNode[]>>();
  /** why the last "load more" of an event node failed: the retry row under its loaded pages */
  private resultsErrors = new WeakMap<EventNode, { error: unknown }>();
  private disposed = false;
  private loadMoreCommand: vscode.Disposable;

  private scoreListener: ScorebotListener = {
    onScore: (frame) => {
      const node = this.liveNodes.get(frame.listId);
      if (node) {
        node.rebuild();
        this._onDidChangeTreeData.fire(node);
      }
    },
    // whether a live score still counts as fresh depends on the connection
    // state, so the cards must be re-rendered when it changes (stale, reconnecting)
    onStatus: () => {
      for (const node of this.liveNodes.values()) {
        node.rebuild();
        this._onDidChangeTreeData.fire(node);
      }
    },
  };

  constructor(
    private loadEvents: () => Promise<EventSummary[]> = api.getEvents,
    private loadEventMatches: (eventId: number) => Promise<Match[]> = api.getEventMatches,
    private loadEventResults: EventResultsLoader = api.getEventResults,
  ) {
    // wired here, not in activate(): the row and what it runs both belong to the view
    this.loadMoreCommand = vscode.commands.registerCommand(LOAD_MORE_EVENT_RESULTS, (event: EventNode | number) => this.loadMoreResults(event));
  }

  getTreeItem(element: EventNode | MatchNode | ResultNode | vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: EventNode | MatchNode | ResultNode | vscode.TreeItem): Promise<(EventNode | MatchNode | ResultNode | vscode.TreeItem)[]> {
    if (element instanceof EventNode) {
      // two independent lists: the one that loads must not be lost with the one that fails
      const [matches, results] = await Promise.all([
        this.loadEventMatches(element.event.id).then(rows, failed),
        this.resultsFor(element).then(rows, failed),
      ]);
      const children: (MatchNode | ResultNode | vscode.TreeItem)[] = [];
      if ('rows' in matches) {
        // only a row without an id, a link and both teams is a filler: an
        // upcoming round whose teams are still TBD is a real schedule entry
        const real = matches.rows.filter((m) => m.id || m.url || !(isUnknownTeam(m.team1.name) && isUnknownTeam(m.team2.name)));
        children.push(...sortMatches(real).map((m) => new MatchNode(asDisplayed(m), (n) => this._onDidChangeTreeData.fire(n))));
      } else {
        children.push(errorItem(matches.error));
      }
      if ('rows' in results) {
        children.push(...results.rows);
        if (!element.resultsComplete) {
          // a full page may be followed by another: it is offered, never fetched unprompted.
          // VS Code copies command arguments, so the row passes the event id,
          // never the node: the view looks up the live one (see loadMoreResults)
          const command: vscode.Command = { command: LOAD_MORE_EVENT_RESULTS, title: '', arguments: [element.event.id] };
          const error = this.resultsErrors.get(element);
          if (error) {
            // a "load more" that failed turns its own row into the retry
            const retry = errorItem(error.error);
            retry.command = command;
            children.push(retry);
          } else {
            children.push(loadMoreItem(command));
          }
        }
      } else {
        children.push(errorItem(results.error));
      }
      element.children = children;
      // a node the latest root reload replaced must not subscribe again:
      // nobody will ever ask for its children, so nobody would release it
      if (!this.disposed && this.eventNodes.has(element)) {
        this.syncLiveSubscriptions(element, children);
      }
      return children;
    }
    if (element instanceof MatchNode) {
      return element.children();
    }
    if (element instanceof ResultNode) {
      return element.children();
    }
    if (element) {
      return [];
    }
    try {
      const nodes = (await this.loadEvents()).map((e) => new EventNode(e));
      // the previous nodes are gone for good and their subscriptions with them;
      // the expanded ones subscribe again as soon as their children are requested
      this.releaseAll();
      this.eventNodes = new Set(nodes);
      return nodes;
    } catch (e) {
      return [errorItem(e)];
    }
  }

  /**
   * The result rows of an expanded event. The first page is requested here
   * unless it is in already — which is what retries a failed one on the next
   * expand; the pages behind a "load more" are only ever requested by it.
   */
  private resultsFor(node: EventNode): Promise<ResultNode[]> {
    if (node.results.length || node.resultsComplete) {
      return Promise.resolve(node.results);
    }
    return this.loadResultsPage(node);
  }

  /** Loads the next results page of the node, the first one included; a request in flight is shared. Resolves to every row of the node. */
  private loadResultsPage(node: EventNode): Promise<ResultNode[]> {
    const pending = this.resultsFlights.get(node);
    if (pending) {
      return pending;
    }
    const flight: Promise<ResultNode[]> = this.loadEventResults(node.event.id, node.results.length)
      .then((page) => {
        // only a short page proves that nothing follows
        node.resultsComplete = page.length < api.RESULTS_PAGE_SIZE;
        this.resultsErrors.delete(node);
        node.results.push(...page.map((r) => new ResultNode(r, (n) => this._onDidChangeTreeData.fire(n))));
        return node.results;
      })
      .finally(() => this.resultsFlights.delete(node));
    this.resultsFlights.set(node, flight);
    return flight;
  }

  /**
   * The "load more results…" row of an event: appends the next page, then the
   * event is rendered again. A page that fails to load leaves the rows that
   * are in and turns the row into the retry.
   *
   * Takes the event's node or its id. A command argument is not the node by
   * the time it arrives — VS Code hands over a plain copy of it — so the
   * event id is read off it and the live node of the current root list is
   * used, the only one whose loaded pages count.
   */
  public async loadMoreResults(event: EventNode | number): Promise<void> {
    const id = typeof event === 'number' ? event : event?.event?.id;
    const node = id === undefined ? undefined : [...this.eventNodes].find((n) => n.event.id === id);
    if (!node || node.resultsComplete) {
      return;
    }
    try {
      await this.loadResultsPage(node);
    } catch (e) {
      if (!node.results.length) {
        // no page is in: the error row of the expand stays, the next expand asks again
        return;
      }
      this.resultsErrors.set(node, { error: e });
    }
    this._onDidChangeTreeData.fire(node);
  }

  /** Bring the held subscriptions in line with the live matches of every event node's last children. */
  private syncLiveSubscriptions(event: EventNode, children: (MatchNode | ResultNode | vscode.TreeItem)[]): void {
    const live = new Set<number>();
    for (const child of children) {
      if (child instanceof MatchNode && child.match.live) {
        live.add(child.match.id);
        this.liveNodes.set(child.match.id, child);
      }
    }
    if (live.size) {
      this.liveIds.set(event, live);
    } else {
      this.liveIds.delete(event);
    }
    const wanted = new Set<number>();
    for (const ids of this.liveIds.values()) {
      for (const id of ids) {
        wanted.add(id);
      }
    }
    // new ids before old ones: releasing first would empty the shared set for
    // an instant when an event's live list turns over, reopening the socket
    for (const id of wanted) {
      if (!this.held.has(id)) {
        scorebot.subscribeScores(id, this.scoreListener);
      }
    }
    for (const id of this.held) {
      if (!wanted.has(id)) {
        scorebot.unsubscribe(id, this.scoreListener);
        this.liveNodes.delete(id);
      }
    }
    this.held = wanted;
  }

  private releaseAll(): void {
    scorebot.unsubscribeAll(this.scoreListener);
    this.liveIds.clear();
    this.held.clear();
    this.liveNodes.clear();
  }

  /**
   * Releases every subscription the view holds; a children load still in
   * flight must not re-subscribe either. The "load more" command goes with it.
   */
  dispose(): void {
    this.disposed = true;
    this.releaseAll();
    this.loadMoreCommand.dispose();
  }

  public async refresh(): Promise<void> {
    await api.clearAllCaches();
    this._onDidChangeTreeData.fire(undefined);
  }
}
