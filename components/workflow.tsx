'use client';

import { useState } from 'react';
import { ArrowRight, AudioLines, Download, Sparkles, Upload } from 'lucide-react';

const steps = [
  { icon: Upload, name: 'Bring your video', tech: 'Upload MP4 or Direct URL', title: 'Start with something worth sharing.', detail: 'Upload an MP4 up to 100 MB or paste a direct video file URL. Videos can be up to 30 minutes; direct URLs support up to 256 MB. YouTube page links aren’t supported.', visual: 'YOUR ORIGINAL VIDEO', lines: ['MP4 upload', 'Direct video URL', 'Up to 30 minutes'] },
  { icon: AudioLines, name: 'Let AI listen', tech: 'Whisper AI Speech Transcript', title: 'Every word, with its place in time.', detail: 'Whisper AI turns speech into a timed transcript so the studio can find moments in context. When speech analysis isn’t available, automatic preview selections can still produce clips.', visual: 'THE WORDS BEHIND THE MOMENT', lines: ['02:14  “Your best idea…”', '02:22  “…is the one you almost…”', '02:35  “…didn’t share.”'] },
  { icon: Sparkles, name: 'Find the hook', tech: 'AI Viral Hook & Score Selection', title: 'Find the moments that make people stop.', detail: 'AI selects hooks and source timestamps, with a virality estimate and a rationale for each selection. Scores help you choose a post; they aren’t a promise of performance.', visual: 'A LITTLE CREATIVE INTELLIGENCE', lines: ['Hook selected', 'Virality estimate: 96 / 100', 'A clear, relatable opening'] },
  { icon: Download, name: 'Make the cut', tech: 'FFmpeg Instant MP4 Clips', title: 'Less time editing. More time creating.', detail: 'FFmpeg renders up to three MP4 clips in the cloud. Preview the finished clips in your studio, copy a hook, and download an MP4 when it’s ready.', visual: 'READY FOR YOUR NEXT POST', lines: ['Up to 3 MP4 clips', 'Preview in your studio', 'Download & share'] },
];

export function Workflow() {
  const [active, setActive] = useState(0);
  const step = steps[active];
  const Icon = step.icon;
  return <section id="how-it-works" className="workflow section-shell">
    <div className="section-heading"><div><span className="eyebrow">FROM LONG FORM TO LET’S GO</span><h2>Four steps. A whole new feed.</h2></div><p>You bring the story.<br />Your studio finds the moments.</p></div>
    <div className="workflow-tabs" role="tablist" aria-label="How the studio works">{steps.map((item, index) => {
      const StepIcon = item.icon;
      return <button id={`workflow-tab-${index}`} key={item.name} type="button" role="tab" aria-selected={active === index} aria-controls="workflow-panel" tabIndex={active === index ? 0 : -1} className={active === index ? 'active' : ''} onClick={() => setActive(index)} onKeyDown={(event) => {
        const next = event.key === 'ArrowRight' ? (index + 1) % 4 : event.key === 'ArrowLeft' ? (index + 3) % 4 : event.key === 'Home' ? 0 : event.key === 'End' ? 3 : null;
        if (next !== null) { event.preventDefault(); setActive(next); document.getElementById(`workflow-tab-${next}`)?.focus(); }
      }}><span className="workflow-icon"><StepIcon size={21} /></span><span><small>0{index + 1}</small><strong>{item.name}</strong><em>{item.tech}</em></span><ArrowRight size={17} /></button>;
    })}</div>
    <div id="workflow-panel" role="tabpanel" aria-labelledby={`workflow-tab-${active}`} tabIndex={0} className="workflow-panel">
      <div key={`copy-${active}`} className="animate-enter"><span className="eyebrow accent">STEP 0{active + 1}</span><h3>{step.title}</h3><p>{step.detail}</p></div>
      <div key={`visual-${active}`} className="workflow-visual animate-enter"><span className="workflow-visual-icon"><Icon size={30} /></span><div><small>{step.visual}</small>{step.lines.map((line) => <span key={line}>{line}</span>)}</div><span className="workflow-large-number">0{active + 1}</span></div>
    </div>
  </section>;
}
