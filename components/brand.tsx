import Link from 'next/link';
import { Scissors } from 'lucide-react';

export function Brand() {
  return <Link href="/" className="brand" aria-label="ToolStack Clipper home">
    <span className="brand-mark"><Scissors size={21} strokeWidth={2.5} /></span>
    <span>ToolStack <strong>Clipper<span className="brand-dot">.</span></strong><small>CREATOR STUDIO</small></span>
  </Link>;
}
