/** The highest of `amounts`, which holds at least one. */
export const highestOf = (amounts: bigint[]) =>
  amounts.reduce((highest, amount) => (amount > highest ? amount : highest));

/** The lowest of `amounts`, which holds at least one. */
export const lowestOf = (amounts: bigint[]) =>
  amounts.reduce((lowest, amount) => (amount < lowest ? amount : lowest));
