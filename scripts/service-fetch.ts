export async function serviceFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (init?.signal?.aborted || !(error instanceof TypeError)) throw error;
    const origin = new URL(input).origin;
    throw new Error(`Cannot reach Harness service at ${origin}. Check the service or start it with harness serve (or npm start). ${error.message}`, { cause: error });
  }
}
