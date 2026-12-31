import { zeroAddress } from 'viem';

import type { Trait } from '../../engine/market';
import { wethBidStep } from '../../engine/priceStep';
import type { GondiApi, OrdersFilter } from '../../gondi/api';
import { WETH } from '../../gondi/market';

/**
 * The price step a bid at the `slug` collection's floor takes (GONDI and OpenSea share one grid, so
 * it does not depend on the venue), its floor (the cheapest ETH or WETH listing) and
 * its top bid (the highest WETH collection bid on any marketplace GONDI indexes), in wei; `null`
 * for a floor or top bid the collection has none of. With a `trait`, the floor is the cheapest
 * listing of an item with it, and the top bid the highest bid such an item sells into: one on the
 * trait or a collection bid, the bids a trait bid competes with. The top bid is display-only, so a
 * failed read of it leaves it `undefined` rather than failing the step and floor the editor's
 * warnings need.
 *
 * IMPLEMENTATION NOTE: `listOrdersV2` sorted by `PRICE` descending ranks bids on their raw `price`,
 * so the first order of each book is its best bid. The top bid is the highest of the books' first
 * orders: the trait's and the collection's books are read apart, as `GondiMarket` reads them.
 */
export const collectionPricing = async (
  api: Pick<GondiApi, 'collectionMarket' | 'orders' | 'traitMarket'>,
  slug: string,
  trait?: Trait,
) => {
  const market = await api.collectionMarket({ slug, currencies: [zeroAddress, WETH] });
  const traitMarket =
    trait && (await api.traitMarket(market.collectionId, trait, [zeroAddress, WETH]));
  const books: Pick<OrdersFilter, 'collections' | 'traits' | 'orderTypes'>[] = [
    { collections: [market.collectionId], orderTypes: ['COLLECTION'] },
    ...(traitMarket ? [{ traits: [traitMarket.traitId], orderTypes: ['TRAIT' as const] }] : []),
  ];
  const floor = traitMarket ? traitMarket.floorPrice : market.floorPrice;
  const topBid = await Promise.all(
    books.map((book) =>
      api.orders({
        side: 'BID',
        ...book,
        currencies: [WETH],
        sortBy: [{ field: 'PRICE', order: 'DESC' }],
        limit: 1,
      }),
    ),
  ).then(
    (reads) =>
      reads
        .flatMap(({ orders }) => orders)
        .reduce<
          bigint | null
        >((highest, order) => (highest === null || order.price > highest ? order.price : highest), null),
    () => undefined,
  );
  return { priceStep: wethBidStep(floor ?? 0n), floor, topBid };
};
