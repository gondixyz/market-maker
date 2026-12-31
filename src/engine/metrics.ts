import { formatEther } from 'viem';

import type { Fill } from './market';
import { type CollectionLoss, itemKey } from './pnl';
import type { CollectionTopOfBook, LiveOrder, RoundReport, TaskReport } from './runner';

type Labels = Record<string, string>;

/** One metric: its name, help text and samples, all gauges. */
type Metric = { name: string; help: string; samples: { labels: Labels; value: number }[] };

const toEth = (wei: bigint) => Number(formatEther(wei));

const escapeLabel = (value: string) =>
  value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');

const formatLabels = (labels: Labels) => {
  const pairs = Object.entries(labels).map(([key, value]) => `${key}="${escapeLabel(value)}"`);
  return pairs.length === 0 ? '' : `{${pairs.join(',')}}`;
};

const taskLabels = ({ task }: TaskReport): Labels => ({
  task: task.id,
  collection: task.collection,
});

const reasonOf = ({ state }: TaskReport) =>
  state.status === 'waiting' || state.status === 'halted' ? state.reason : '';

const isBidReport = (report: TaskReport) => report.task.kind !== 'listing';

/** The held items at the floor, in ETH, or `undefined` while unread or held without a floor. */
const heldValueOf = ({ held, floorPrice }: TaskReport) => {
  if (held === null || (held > 0 && floorPrice === null)) return undefined;
  return toEth(BigInt(held) * (floorPrice ?? 0n));
};

/** Every sample the round's tasks give `select`, one per task it returns a value for. */
const perTask = (
  report: RoundReport,
  select: (task: TaskReport) => number | undefined,
): Metric['samples'] =>
  report.tasks.flatMap((task) => {
    const value = select(task);
    return value === undefined ? [] : [{ labels: taskLabels(task), value }];
  });

/** One sample per collection whose top of book has the side `select` picks, in ETH. */
const topOfBookSamples = (
  { topOfBook }: RoundReport,
  select: (book: CollectionTopOfBook) => bigint | null,
): Metric['samples'] =>
  topOfBook.flatMap((book) => {
    const price = select(book);
    return price === null ? [] : [{ labels: { collection: book.collection }, value: toEth(price) }];
  });

/** Each collection's loss and caps of `lossLimits.perCollection`, per window, in ETH. */
const collectionLossMetrics = (collections: CollectionLoss[]): Metric[] => {
  const windows = collections.flatMap((collection) => [
    {
      labels: { collection: collection.slug, window: 'day' },
      loss: collection.dailyLoss,
      limit: collection.dailyLimit,
    },
    {
      labels: { collection: collection.slug, window: 'week' },
      loss: collection.weeklyLoss,
      limit: collection.weeklyLimit,
    },
  ]);
  return [
    {
      name: 'market_maker_collection_loss_eth',
      help: "The collection's loss over the UTC day or the ISO week, in ETH, for each collection traded this week.",
      samples: windows.map(({ labels, loss }) => ({ labels, value: toEth(loss) })),
    },
    {
      name: 'market_maker_collection_loss_limit_eth',
      help: "The collection's loss cap of each window, a percent of its floor, in ETH; absent without perCollection or a floor.",
      samples: windows.flatMap(({ labels, limit }) =>
        limit === null ? [] : [{ labels, value: toEth(limit) }],
      ),
    },
    {
      name: 'market_maker_collection_loss_limit_reached',
      help: "Whether the collection's bids are stopped for its own loss.",
      samples: collections.map((collection) => ({
        labels: { collection: collection.slug },
        value: collection.reached ? 1 : 0,
      })),
    },
  ];
};

const lossMetrics = ({ loss, lossLimits }: RoundReport): Metric[] => {
  if (!loss || !lossLimits) return [];
  const windows = [
    { window: 'day', limit: lossLimits.dailyUsd },
    { window: 'week', limit: lossLimits.weeklyUsd },
  ];
  const measured = loss.status === 'measured' ? loss : undefined;
  return [
    {
      name: 'market_maker_loss_limit_usd',
      help: "The wallet's loss cap of each window, in USD; absent for a window without one.",
      samples: windows.flatMap(({ window, limit }) =>
        limit === undefined ? [] : [{ labels: { window }, value: limit }],
      ),
    },
    {
      name: 'market_maker_loss_usd',
      help: "The wallet's loss over the UTC day or the ISO week, in USD; absent while unmeasured.",
      samples: measured
        ? [
            { labels: { window: 'day' }, value: measured.dailyLossUsd },
            { labels: { window: 'week' }, value: measured.weeklyLossUsd },
          ]
        : [],
    },
    {
      name: 'market_maker_loss_measured',
      help: 'Whether the loss could be measured this round; 0 stops the bidding.',
      samples: [{ labels: {}, value: measured ? 1 : 0 }],
    },
    {
      name: 'market_maker_loss_limit_reached',
      help: "Whether every bid is stopped for the loss: the wallet's at a cap, or unmeasured.",
      samples: [{ labels: {}, value: !measured || measured.reached ? 1 : 0 }],
    },
    ...collectionLossMetrics(measured?.collections ?? []),
  ];
};

const toUsd = (wei: bigint, ethUsd: number) => toEth(wei) * ethUsd;

const pnlMetrics = ({ pnl }: RoundReport): Metric[] => {
  if (!pnl) return [];
  return [
    {
      name: 'market_maker_eth_usd',
      help: 'The price of one ETH in USD the P&L and the loss were valued at.',
      samples: [{ labels: {}, value: pnl.ethUsd }],
    },
    {
      name: 'market_maker_realized_pnl_usd',
      help: "What the collection's sales since lossLimits.since made over their cost, net of fees, in USD.",
      samples: pnl.collections.map(({ slug, realized }) => ({
        labels: { collection: slug },
        value: toUsd(realized, pnl.ethUsd),
      })),
    },
    {
      name: 'market_maker_unrealized_pnl_usd',
      help: "What the collection's held items would make sold at the floor, net of fees, in USD; absent with no floor.",
      samples: pnl.collections.flatMap(({ slug, unrealized }) =>
        unrealized === null
          ? []
          : [{ labels: { collection: slug }, value: toUsd(unrealized, pnl.ethUsd) }],
      ),
    },
    {
      name: 'market_maker_average_cost_eth',
      help: 'The average price paid for the items bought since lossLimits.since and still held, in ETH; absent with none.',
      samples: pnl.collections.flatMap(({ slug, averageCost }) =>
        averageCost === null ? [] : [{ labels: { collection: slug }, value: toEth(averageCost) }],
      ),
    },
    {
      name: 'market_maker_invested_eth',
      help: 'What the items bought since lossLimits.since and still held cost, in ETH.',
      samples: pnl.collections.map(({ slug, invested }) => ({
        labels: { collection: slug },
        value: toEth(invested),
      })),
    },
  ];
};

/**
 * A task's orders with their rank, best price first from 1, among those on the same side, venue
 * and item. The rank tells a ladder's offers apart with the same few values every round; an order
 * id would start a new time series on each reprice, thousands a day.
 */
const rankedOrders = (orders: LiveOrder[]): { order: LiveOrder; rank: number }[] => {
  const ranks = new Map<string, number>();
  const bestFirst = [...orders].sort((first, second) => {
    const ascending = Number(first.price - second.price);
    return first.side === 'bid' ? -ascending : ascending;
  });
  return bestFirst.map((order) => {
    const key = `${order.side}#${order.venue}#${order.tokenId ?? ''}`;
    const rank = (ranks.get(key) ?? 0) + 1;
    ranks.set(key, rank);
    return { order, rank };
  });
};

const orderMetrics = (report: RoundReport): Metric[] => {
  const orders = report.tasks.flatMap((task) =>
    rankedOrders(task.orders).map(({ order, rank }) => ({
      labels: {
        ...taskLabels(task),
        side: order.side,
        venue: order.venue,
        token_id: order.tokenId?.toString() ?? '',
        rank: rank.toString(),
      },
      order,
    })),
  );
  return [
    {
      name: 'market_maker_order_price_eth',
      help: 'What each live order of the wallet bids or asks, in ETH.',
      samples: orders.map(({ labels, order }) => ({ labels, value: toEth(order.price) })),
    },
    {
      name: 'market_maker_order_remaining',
      help: 'How many items each live order may still buy or sell.',
      samples: orders.map(({ labels, order }) => ({ labels, value: order.remaining })),
    },
    {
      name: 'market_maker_order_expiration_timestamp_seconds',
      help: 'When each live order expires, in Unix seconds.',
      samples: orders.map(({ labels, order }) => ({
        labels,
        value: order.expiration.getTime() / 1_000,
      })),
    },
  ];
};

type CounterpartyKind = 'new' | 'returning';

/**
 * Each fill's counterparty as `new`, the first fill with that wallet since `lossLimits.since` on
 * any collection or side, or `returning`, keyed by the fill; fills with no counterparty are absent.
 */
const counterpartyKinds = (fills: Fill[]): Map<Fill, CounterpartyKind> => {
  const seen = new Set<string>();
  const kinds = new Map<Fill, CounterpartyKind>();
  const ordered = [...fills].sort(
    (first, second) => first.timestamp.getTime() - second.timestamp.getTime(),
  );
  for (const fill of ordered) {
    if (fill.counterparty === undefined) continue;
    const wallet = fill.counterparty.toLowerCase();
    kinds.set(fill, seen.has(wallet) ? 'returning' : 'new');
    seen.add(wallet);
  }
  return kinds;
};

/** How many fills each group of `labels` holds. */
const countsBy = (labelled: Labels[]): Metric['samples'] => {
  const counts = new Map<string, { labels: Labels; value: number }>();
  for (const labels of labelled) {
    const key = JSON.stringify(labels);
    const count = counts.get(key) ?? { labels, value: 0 };
    count.value += 1;
    counts.set(key, count);
  }
  return [...counts.values()];
};

/** The fills by whether the other wallet was new or returning, per collection, side and marketplace. */
const counterpartyMetric = (fills: Fill[], kinds: Map<Fill, CounterpartyKind>): Metric => ({
  name: 'market_maker_counterparty_fills',
  help: 'Fills since lossLimits.since by whether the other wallet was new (its first fill with the bot) or returning.',
  samples: countsBy(
    fills.flatMap((fill) => {
      const kind = kinds.get(fill);
      return kind === undefined
        ? []
        : [
            {
              collection: fill.slug,
              side: fill.side,
              marketplace: fill.marketplace ?? '',
              counterparty: kind,
            },
          ];
    }),
  ),
});

/** What identifies a sale among the fills and the P&L's sales: its item and when it sold. */
const saleKey = (sale: Pick<Fill, 'slug' | 'tokenId' | 'timestamp'>) =>
  `${itemKey(sale)}@${sale.timestamp.getTime()}`;

const fillMetrics = (report: RoundReport): Metric[] => {
  if (!report.lossLimits) return [];
  const kinds = counterpartyKinds(report.fills);
  const labelsOf = (fill: Fill): Labels => ({
    collection: fill.slug,
    side: fill.side,
    token_id: fill.tokenId.toString(),
    filled_at: fill.timestamp.toISOString(),
    marketplace: fill.marketplace ?? '',
    wallet: fill.counterparty?.toLowerCase() ?? '',
    counterparty: kinds.get(fill) ?? '',
  });
  const profits = new Map(report.pnl?.sales.map((sale) => [saleKey(sale), sale]));
  const sales = report.fills.flatMap((fill) => {
    const sale = fill.side === 'sell' ? profits.get(saleKey(fill)) : undefined;
    return sale ? [{ labels: labelsOf(fill), sale }] : [];
  });
  const totals = new Map<string, { labels: Labels; count: number; volume: bigint }>();
  for (const fill of report.fills) {
    const key = `${fill.slug}#${fill.side}`;
    const total = totals.get(key) ?? {
      labels: { collection: fill.slug, side: fill.side },
      count: 0,
      volume: 0n,
    };
    total.count += 1;
    total.volume += fill.price;
    totals.set(key, total);
  }
  return [
    {
      name: 'market_maker_fills',
      help: 'Items the wallet bought or sold since lossLimits.since.',
      samples: [...totals.values()].map(({ labels, count }) => ({ labels, value: count })),
    },
    {
      name: 'market_maker_fill_volume_eth',
      help: 'What those fills paid, in ETH, before royalties and fees.',
      samples: [...totals.values()].map(({ labels, volume }) => ({ labels, value: toEth(volume) })),
    },
    {
      name: 'market_maker_fill_price_eth',
      help: 'What each of those fills paid, in ETH, before royalties and fees, labelled with when, where and with which wallet it filled.',
      samples: report.fills.map((fill) => ({ labels: labelsOf(fill), value: toEth(fill.price) })),
    },
    {
      name: 'market_maker_fill_entry_price_eth',
      help: 'What the wallet paid for the item each sale sold, in ETH, with the labels of its market_maker_fill_price_eth; absent for a buy and for an item not bought since lossLimits.since.',
      samples: sales.map(({ labels, sale }) => ({ labels, value: toEth(sale.cost) })),
    },
    {
      name: 'market_maker_fill_profit_eth',
      help: 'What each of those sales made over its entry price, net of royalties and fees, in ETH.',
      samples: sales.map(({ labels, sale }) => ({ labels, value: toEth(sale.profit) })),
    },
    counterpartyMetric(report.fills, kinds),
  ];
};

/** Every metric a round reports, before formatting. */
const metricsOf = (report: RoundReport): Metric[] => [
  {
    name: 'market_maker_round_timestamp_seconds',
    help: 'When the latest round finished, in Unix seconds.',
    samples: [{ labels: {}, value: report.finishedAt.getTime() / 1_000 }],
  },
  {
    name: 'market_maker_round_duration_seconds',
    help: 'How long the latest round took.',
    samples: [{ labels: {}, value: report.durationMs / 1_000 }],
  },
  {
    name: 'market_maker_exposure_limit_eth',
    help: "The most the wallet's live bids may commit at once, in ETH.",
    samples: [{ labels: {}, value: toEth(report.exposureLimit) }],
  },
  {
    name: 'market_maker_committed_eth',
    help: 'What every live bid commits against the exposure limit, in ETH.',
    samples: [{ labels: {}, value: toEth(report.committed) }],
  },
  {
    name: 'market_maker_task_status',
    help: "1 on the task's current status, with the reason it waits or halted.",
    samples: report.tasks.map((task) => ({
      labels: {
        ...taskLabels(task),
        kind: task.task.kind,
        status: task.state.status,
        reason: reasonOf(task),
      },
      value: 1,
    })),
  },
  {
    name: 'market_maker_task_failures',
    help: 'How many rounds in a row the task has failed; 0 when it is not failing.',
    samples: perTask(report, ({ state }) => (state.status === 'failing' ? state.failures : 0)),
  },
  {
    name: 'market_maker_bid_commitment_eth',
    help: "What the task's live bid commits against the exposure limit, in WETH.",
    samples: perTask(report, (task) => (isBidReport(task) ? toEth(task.commitment) : undefined)),
  },
  {
    name: 'market_maker_floor_price_eth',
    help: "The collection's floor as the task last read it, in ETH.",
    samples: perTask(report, ({ floorPrice }) =>
      floorPrice === null ? undefined : toEth(floorPrice),
    ),
  },
  {
    name: 'market_maker_reference_floor_eth',
    help: 'The floor when the task started, which haltOnFloorMovePercent compares against, in ETH.',
    samples: perTask(report, ({ referenceFloor }) =>
      referenceFloor === null ? undefined : toEth(referenceFloor),
    ),
  },
  {
    name: 'market_maker_held_items',
    help: "The collection's items the wallet held as the task last read it; absent before a read.",
    samples: perTask(report, ({ held }) => held ?? undefined),
  },
  {
    name: 'market_maker_held_value_eth',
    help: 'Those items valued at the floor, as maxHeldValue counts them, in ETH; absent unvalued.',
    samples: perTask(report, heldValueOf),
  },
  {
    name: 'market_maker_max_held_value_eth',
    help: "The task's maxHeldValue, in ETH.",
    samples: perTask(report, ({ task }) =>
      task.kind !== 'listing' && task.maxHeldValue !== undefined
        ? toEth(task.maxHeldValue)
        : undefined,
    ),
  },
  {
    name: 'market_maker_best_competing_bid_eth',
    help: "The collection's best bid that is not the wallet's, as the task last read it, in WETH.",
    samples: perTask(report, ({ bestCompetingBid }) =>
      bestCompetingBid === null ? undefined : toEth(bestCompetingBid),
    ),
  },
  {
    name: 'market_maker_lowest_competing_ask_eth',
    help: "The collection's cheapest listing that is not the wallet's, as the task last read it, in ETH.",
    samples: perTask(report, ({ lowestCompetingAsk }) =>
      lowestCompetingAsk === null ? undefined : toEth(lowestCompetingAsk),
    ),
  },
  {
    name: 'market_maker_listing_approved',
    help: "Whether the marketplace may move the collection's items out of the wallet; 0 keeps every listing of the task waiting.",
    samples: perTask(report, ({ approved }) => (approved === null ? undefined : Number(approved))),
  },
  {
    name: 'market_maker_gondi_best_bid_eth',
    help: "The collection's best live collection bid on GONDI, whoever made it, the wallet's included, in WETH.",
    samples: topOfBookSamples(report, ({ bestBid }) => bestBid),
  },
  {
    name: 'market_maker_gondi_best_ask_eth',
    help: "The collection's cheapest live listing on GONDI, whoever made it, the wallet's included, in ETH.",
    samples: topOfBookSamples(report, ({ bestAsk }) => bestAsk),
  },
  ...orderMetrics(report),
  ...lossMetrics(report),
  ...pnlMetrics(report),
  ...fillMetrics(report),
];

/**
 * The round as Prometheus text exposition, every metric a gauge. Without `timestamp` the samples
 * carry none, so whatever receives them stamps them on arrival; a backtest passes the replayed
 * moment instead. A metric with no sample this round is left out.
 *
 * IMPLEMENTATION NOTE: the format is one `# HELP` and one `# TYPE` line per metric, then one
 * `name{label="value",...} value [timestamp]` line per sample, the optional timestamp in
 * milliseconds since the epoch, label values escaping `\`, `"` and newlines
 * (https://prometheus.io/docs/instrumenting/exposition_formats/#text-based-format).
 */
export const metricsText = (report: RoundReport, timestamp?: Date) =>
  metricsOf(report)
    .filter((metric) => metric.samples.length > 0)
    .map((metric) =>
      [
        `# HELP ${metric.name} ${metric.help}`,
        `# TYPE ${metric.name} gauge`,
        ...metric.samples.map(
          ({ labels, value }) =>
            `${metric.name}${formatLabels(labels)} ${value}` +
            (timestamp === undefined ? '' : ` ${timestamp.getTime()}`),
        ),
      ].join('\n'),
    )
    .join('\n')
    .concat('\n');
