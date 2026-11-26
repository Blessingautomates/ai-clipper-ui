export class StudioRequestError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function readResponse(response: Response) {
  const data = await response.json();
  if (!response.ok) {
    throw new StudioRequestError(response.status === 401 ? 'Please sign in to continue.' : data.error || 'Request failed', response.status);
  }
  return data;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}
