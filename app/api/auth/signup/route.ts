import { authenticate } from '@/lib/auth-handler';

export async function POST(request: Request) {
  return authenticate(request, true);
}
