import { redirect } from 'next/navigation';

export const metadata = {
  title: '声纹 - WorkDash',
};

// Voiceprint management now lives in the control console; keep this route as
// a redirect so old bookmarks and links still land in the right place.
export default function VoiceprintPage() {
  redirect('/control#voiceprint');
}
