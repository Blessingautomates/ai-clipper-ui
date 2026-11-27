import Link from 'next/link';
import { ArrowRight, ArrowUpRight, Check, Clapperboard, Scissors, Sparkles } from 'lucide-react';
import { Brand } from '@/components/brand';
import { StudioDemo } from '@/components/studio-demo';
import { ThemeToggle } from '@/components/theme-toggle';
import { Workflow } from '@/components/workflow';

export default function HomePage() {
  return <>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="site-header"><nav className="nav-shell" aria-label="Main navigation"><Brand /><div className="nav-actions"><a href="#how-it-works" className="nav-how">How It Works</a><ThemeToggle /><Link href="/login" prefetch={false} className="nav-signin">Sign In</Link><Link href="/login?mode=signup" prefetch={false} className="button button-primary button-small">Get Started <ArrowUpRight size={15} /></Link></div></nav></header>
    <main id="main">
      <section className="hero section-shell">
        <div className="hero-copy"><span className="eyebrow hero-eyebrow"><span className="live-dot" /> YOUR CONTENT. MAIN CHARACTER ENERGY.</span>
          <h1>You make<br /> the content.<br /><span>We find</span><br /> <span className="hero-last">the <em>magic.</em><Sparkles className="hero-spark" aria-hidden="true" /></span></h1>
          <p>Your long videos are full of great moments. Turn them into up to three attention-grabbing MP4 clips with AI that finds the hook and makes the cut.</p>
          <div className="hero-actions"><Link href="/login?mode=signup" prefetch={false} className="button button-primary">Open your studio <ArrowRight size={18} /></Link><a href="#how-it-works" className="button button-outline"><Clapperboard size={17} /> See how it works</a></div>
          <div className="hero-limits"><span><Check size={14} /> MP4 uploads up to 100 MB</span><span><Check size={14} /> Direct video URLs</span><span><Check size={14} /> Up to 30 minutes</span></div>
          <p className="hero-note">Supports YouTube and direct video links up to 256 MB.</p>
        </div>
        <StudioDemo />
      </section>
      <div className="creator-strip"><div className="section-shell"><span>LESS SCRUBBING.</span><Scissors size={19} /><strong>MORE CREATING.</strong><Sparkles size={19} /><span>FIND THE HOOK.</span><Scissors size={19} /><strong>MAKE THE CUT.</strong><Sparkles size={19} /></div></div>
      <Workflow />
      <section className="landing-cta section-shell"><span className="eyebrow">YOUR NEXT GREAT CLIP IS ALREADY IN THERE</span><h2>Give your content<br /><span>another life.</span></h2><Link href="/login?mode=signup" prefetch={false} className="button button-primary">Let’s make some clips <ArrowUpRight size={19} /></Link><span className="cta-scissors" aria-hidden="true"><Scissors /></span></section>
    </main>
    <footer className="site-footer section-shell"><Brand /><p>Made for the moments worth sharing.</p><Link href="/login" prefetch={false}>Enter your studio <ArrowUpRight size={14} /></Link></footer>
  </>;
}
