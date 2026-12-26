export async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) {
    return [];
  }
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency), values.length));
  const output = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) {
        return;
      }
      output[index] = await mapper(values[index], index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return output;
}
