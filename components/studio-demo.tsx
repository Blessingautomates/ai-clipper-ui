'use client';

import { type CSSProperties, useEffect, useState } from 'react';
import { ArrowUpRight, AudioLines, Check, Film, Pause, Play, Sparkles } from 'lucide-react';
import { timestamp } from '@/lib/studio-jobs.mjs';

const presets = [
  { name: 'Podcast Hook', category: 'THE CONVERSATION', source: 'The creative mindset.mp4', duration: 1458, theme: 'podcast', clips: [
    { title: 'Your next big idea', hook: '“Your best idea is the one you almost didn’t share.”', start: 134, end: 168, score: 96 },
    { title: 'Stop waiting. Start making.', hook: '“Confidence comes after you hit publish.”', start: 512, end: 544, score: 92 },
    { title: 'The creativity shortcut', hook: '“Make something only you could make.”', start: 965, end: 998, score: 89 },
  ] },
  { name: 'Travel Reel', category: 'OFF THE BEATEN PATH', source: 'A weekend in the mountains.mp4', duration: 1122, theme: 'travel', clips: [
    { title: 'The hidden route', hook: '“The best view isn’t on the map.”', start: 82, end: 113, score: 94 },
    { title: 'A little further', hook: '“We almost turned back right here.”', start: 370, end: 402, score: 91 },
    { title: 'Worth the early alarm', hook: '“This is what 5 AM looks like.”', start: 728, end: 760, score: 88 },
  ] },
  { name: 'Tech Breakdown', category: 'NEXT IN TECH', source: 'The AI tools worth your time.mp4', duration: 1266, theme: 'tech', clips: [
    { title: 'The workflow upgrade', hook: '“This one change saved me hours.”', start: 182, end: 215, score: 97 },
    { title: 'Less busywork. More ideas.', hook: '“Let the machine do the boring part.”', start: 554, end: 586, score: 93 },
    { title: 'Try this first', hook: '“You don’t need ten tools. Start with one.”', start: 920, end: 951, score: 90 },
  ] },
];

const scanDuration = 2600;

export function StudioDemo() {
  const [selected, setSelected] = useState(0);
  const [playing, setPlaying] = useState<number | null>(0);
  const [phase, setPhase] = useState(0);
  const [replay, setReplay] = useState(0);
  const preset = presets[selected];
  const allClipsFound = phase === preset.clips.length;

  useEffect(() => {
    const timers = preset.clips.map((clip, index) => setTimeout(() => setPhase(index + 1), clip.end / preset.duration * scanDuration));
    return () => timers.forEach(clearTimeout);
  }, [preset, replay]);

  function choose(index: number) {
    setSelected(index);
    setPhase(0);
    setPlaying(0);
    setReplay((value) => value + 1);
  }

  return <div className="demo-wrap">
    <div className="demo-sticker"><Sparkles size={15} /> Big moments. Small clips.</div>
    <section className="studio-demo" aria-label="Interactive sample studio">
      <header className="demo-header"><span><span className="live-dot" /> LIVE STUDIO DEMO</span><span className="demo-label">Sample content</span></header>
      <div className="demo-presets" aria-label="Choose a sample preset">{presets.map((item, index) =>
        <button key={item.name} type="button" aria-pressed={selected === index} className={selected === index ? 'selected' : ''} onClick={() => choose(index)}>{item.name}</button>
      )}</div>
      <div className="demo-source" key={`${selected}-${replay}`}>
        <div className="demo-file"><span className="file-symbol"><Film size={18} /></span><strong>{preset.source}</strong><span className="mono">{timestamp(preset.duration)}</span></div>
        <div className="source-timeline" aria-hidden="true" style={{ '--scan-duration': `${scanDuration}ms` } as CSSProperties}>
          <div className="waveform" aria-hidden="true">{Array.from({ length: 60 }, (_, index) => <i key={index} style={{ height: `${18 + ((index * 31 + selected * 13) % 70)}%` }} />)}</div>
          {preset.clips.map((clip, index) => <span key={clip.start} className={`timeline-marker ${phase > index ? 'found' : ''}`} style={{ left: `${clip.start / preset.duration * 100}%`, width: `${(clip.end - clip.start) / preset.duration * 100}%` }} />)}
          <span className="timeline-scan" />
        </div>
        <div className="timeline-labels"><span>00:00</span><span className="demo-scan-label"><Sparkles size={12} /> {allClipsFound ? '3 sample hooks found' : 'Scanning for hooks…'}</span><span>{timestamp(preset.duration)}</span></div>
      </div>
      <div className="demo-output-heading"><span><ArrowUpRight size={16} /> Sample clips</span><span role="status">{allClipsFound ? <><Check size={13} /> Sample clips ready</> : 'Creating sample clips…'}</span></div>
      <div className="demo-clips" key={`clips-${selected}-${replay}`}>
        {preset.clips.map((clip, index) => <article key={clip.title} className={`demo-clip ${phase > index ? 'revealed' : ''}`} aria-hidden={phase <= index}>
          <button type="button" className={`demo-preview ${preset.theme} ${phase > index && playing === index ? 'is-playing' : ''}`} aria-label={`${playing === index ? 'Pause' : 'Play'} simulated preview: ${clip.title}, virality score ${clip.score} out of 100`} disabled={phase <= index} onClick={() => setPlaying(playing === index ? null : index)}>
            <span className="preview-score" title="Sample virality score"><Sparkles size={10} /> {clip.score}</span>
            <span className="preview-art" aria-hidden="true"><span /><span /><span /></span>
            <span className="preview-category">{preset.category}</span>
            <span className="preview-title">{clip.title}</span>
            <span className="preview-controls">{playing === index ? <Pause size={13} /> : <Play size={13} />}<span>{playing === index ? 'Playing demo' : 'Preview demo'}</span>{playing === index && <AudioLines size={15} className="demo-audio" />}</span>
            <span className="preview-progress"><i /></span>
          </button>
          <p>{clip.hook}</p><span className="timestamp-pill">{timestamp(clip.start).padStart(5, '0')}–{timestamp(clip.end).padStart(5, '0')}</span>
        </article>)}
      </div>
      <footer className="demo-footer"><span><span className="live-dot green" /> AI selection → MP4 clips</span><button type="button" onClick={() => choose(selected)}>Replay demo <ArrowUpRight size={12} /></button></footer>
    </section>
    <div className="demo-caption">Illustrative vertical previews · actual clip framing follows your source</div>
  </div>;
}
