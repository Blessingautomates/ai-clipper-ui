import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { dispatchWorker } from '@/lib/worker-dispatch';
import { normalizeVideoUrl } from '@/lib/video-source.mjs';

export async function POST(request) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request' }, { status: 400 });
    }
    const framing = body?.framing === undefined ? 'original' : body.framing;
    if (!['original', 'vertical', 'smart_crop', 'blur_backdrop'].includes(framing)) {
      return NextResponse.json({ error: 'Choose Original, 9:16 Smart Crop, or 9:16 Blur Backdrop.' }, { status: 400 });
    }
    const burnCaptions = body?.burnCaptions === undefined ? false : body.burnCaptions;
    const clipLimit = body?.clipLimit ?? null;
    const priorityPrompt = body?.priorityPrompt === undefined ? '' : body.priorityPrompt;
    if (typeof burnCaptions !== 'boolean' || typeof priorityPrompt !== 'string' || priorityPrompt.length > 500
      || (clipLimit !== null && (!Number.isInteger(clipLimit) || clipLimit < 1 || clipLimit > 30))) {
      return NextResponse.json({ error: 'Choose valid clip settings. The manual cap is 1–30 and the prompt limit is 500 characters.' }, { status: 400 });
    }
    let videoUrl = body?.videoUrl;
    if (body?.uploadPath !== undefined) {
      const path = body.uploadPath;
      const prefix = `${user.id}/sources/`;
      if (typeof path !== 'string' || !path.startsWith(prefix)
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.mp4$/i.test(path.slice(prefix.length))) {
        return NextResponse.json({ error: 'Invalid uploaded video.' }, { status: 400 });
      }
      const bucket = process.env.CLIPS_STORAGE_BUCKET || 'clips';
      const { data: info, error: infoError } = await supabase.storage.from(bucket).info(path);
      if (infoError || !info || info.contentType !== 'video/mp4'
        || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > 100 * 1024 * 1024) {
        return NextResponse.json({ error: 'Uploaded video is missing or invalid. Please upload it again.' }, { status: 400 });
      }
      // Persist a stable reference; the worker signs it when it claims the job.
      videoUrl = `${process.env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/${bucket}/${path}`;
    }

    try {
      videoUrl = normalizeVideoUrl(videoUrl);
    } catch (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    const { data, error } = await supabase.rpc('queue_credit_job', {
      p_video_url: videoUrl, p_framing: framing, p_burn_captions: burnCaptions,
      p_clip_limit: clipLimit, p_priority_prompt: priorityPrompt.trim(),
    }).single();

    if (error) {
      if (error.code === 'PT402') {
        return NextResponse.json({ error: 'You have no credits remaining. Video processing requires 1 credit per started minute.' }, { status: 402 });
      }
      console.error('Database insertion error:', error);
      return NextResponse.json(
        { error: 'Failed to create video processing job' },
        { status: 500 }
      );
    }

    const workerDispatch = await dispatchWorker();
    return NextResponse.json({
      success: true,
      message: 'Video submitted for duration and credit checks',
      job: data,
      workerDispatch,
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Server error processing request' },
      { status: 500 }
    );
  }
}
