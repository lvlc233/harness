export async function serviceFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  try {
    const url = new URL(input);
    const token = process.env.HARNESS_SERVICE_TOKEN;
    const headers = new Headers(init?.headers);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (token && local && !headers.has("authorization")) headers.set("authorization", "Bearer " + token);
    return await fetch(input, { ...init, headers, redirect: "error" });
  } catch (error) {
    if (init?.signal?.aborted || !(error instanceof TypeError)) throw error;
    const origin = new URL(input).origin;
    throw new Error(`Cannot reach Harness service at ${origin}. Check the service or start it with harness serve (or npm start). ${error.message}`, { cause: error });
  }
}
