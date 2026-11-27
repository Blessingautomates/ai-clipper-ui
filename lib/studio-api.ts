export class StudioRequestError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function readResponse(response: Response) {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const message = response.status === 401 ? 'Please sign in to continue.' : data?.error || `Request failed (${response.status}).`;
    throw new StudioRequestError(message, response.status);
  }
  return response.json();
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
