/**
 * A fixed, synthetic video for prompt tests and the prompt eval
 * (`npm run eval:prompts`). Invented for this purpose — the people, channel and
 * numbers are fictional — so it can be committed and sent to any provider.
 *
 * It is built to give every format something to work with: two speakers, a
 * thesis, commands and version numbers (technical-analysis), a statistic and a
 * quotable line (quick-notes, atom-notes), named tools (resources), chapters in
 * the description, and a sponsor read the templates say to ignore.
 *
 * The URL is deliberately NOT a YouTube URL: Gemini attaches any YouTube link as
 * a video to watch, and this video does not exist. The eval is text-only.
 */

import type { TranscriptSegment, VideoData } from '../../src/types';

export const EVAL_VIDEO_URL = 'https://videos.example/watch?v=eval-restic';

export const EVAL_VIDEO_DATA: VideoData = {
    title: 'Backups you will actually restore: restic in a home lab (with Dana Ortiz)',
    channelName: 'Homelab Notes',
    duration: 229,
    publishedAt: '2026-03-14',
    description: [
        'Dana Ortiz walks through the restic setup she runs for a three-node home lab.',
        '',
        '0:00 Intro',
        '0:21 Why most home-lab backups fail',
        '1:07 Setting up restic',
        '2:01 Scheduling and pruning',
        '2:49 The restore drill',
        '3:27 Takeaways',
        '',
        'This episode is sponsored by NimbusVPS — use code HOMELAB for 20% off.',
    ].join('\n'),
};

/**
 * One caption per entry, in order. Start times are derived below; the chapter
 * times in the description and the `duration` above match them.
 */
const CAPTIONS = [
    // 0:00 Intro (host)
    "Welcome back to Homelab Notes. I'm Sam, and today I'm talking to Dana Ortiz, who runs infrastructure at a small credit union",
    'and, more importantly for us, runs a three-node home lab that she has actually restored from backup. Twice.',
    'Before we start, this episode is sponsored by NimbusVPS. Use code HOMELAB for twenty percent off your first month.',
    // 0:21 Why backups fail
    "Dana, you said on Mastodon that most home-lab backups aren't backups. What did you mean?",
    "I meant that a backup you've never restored is a hope, not a backup. I surveyed about two hundred people in a homelab forum last year,",
    'and sixty-one percent of them had never once tried a full restore. Of the ones who had, about a third found something missing.',
    'Usually the database. People back up the data directory of Postgres while it is running and get a copy that will not start.',
    'The second failure is that the backup lives on the same machine, or the same NAS, as the thing it is protecting.',
    'So the rule I use is three, two, one: three copies, on two different kinds of storage, one of them off site.',
    // 1:07 Setting up restic
    'And your tool for that is restic. Why restic over, say, Borg?',
    'Both are good. I picked restic because it talks to S3-compatible storage directly, so the off-site copy needs no server of mine.',
    'Everything is encrypted on the client and deduplicated, so the bucket provider only ever sees encrypted chunks.',
    "I'm on restic 0.17.3. The setup is short. First you create the repository:",
    'restic init --repo s3:https://s3.eu-central-1.example.com/lab-backups',
    'It asks for a password. Put that password in your password manager and on paper. Without it the repository is just noise.',
    'Then for each machine, a backup command. On the main server I run restic backup /srv /etc --exclude-caches --one-file-system.',
    'For Postgres I do not back up the data directory at all. I pipe pg_dumpall straight into restic with the stdin flag,',
    'so it is pg_dumpall, pipe, restic backup --stdin --stdin-filename postgres.sql. That gives you a consistent dump every time.',
    // 2:01 Scheduling and pruning
    'How do you schedule it?',
    'A systemd timer, not cron, because the timer has Persistent=true, so if the machine was off at three a.m. it runs when it comes back.',
    'And after every backup I run restic forget with a retention policy: keep-daily 7, keep-weekly 5, keep-monthly 12, and --prune.',
    'Prune actually deletes the data that no snapshot references any more. Without it the bucket only ever grows.',
    'Once a week a second timer runs restic check with --read-data-subset 5%, which downloads a random five percent and verifies it.',
    'That is the part people skip, and it is the part that tells you the bucket has not quietly corrupted something.',
    'My whole lab is about 400 gigabytes, and after deduplication the repository is 160 gigabytes. That costs me about two dollars a month.',
    // 2:49 The restore drill
    'You mentioned you restore twice a year.',
    'Yes. Every January and July I do a restore drill. I take a spare mini PC, wipe it, and restore the main server onto it from the bucket.',
    'restic restore latest --target /mnt/restore, then I load the SQL dump into a fresh Postgres and start the services.',
    'I time it. The first drill took me five hours, because half the steps were only in my head.',
    'Now it is under forty minutes, because every drill ends with me fixing the runbook.',
    "The first drill also found that I wasn't backing up /etc/letsencrypt, so every certificate would have been gone.",
    // 3:27 Takeaways
    'If people do one thing after this episode, what should it be?',
    'Do a restore this weekend. Not a test of the tool, a real restore of one real service onto another machine.',
    'As I like to say: nobody cares about backups, everybody cares about restores.',
    "Dana Ortiz, thank you. Links to restic and Dana's runbook template are in the description.",
];

/** Seconds per word, roughly conversational speed. */
const SECONDS_PER_WORD = 0.36;

export const EVAL_SEGMENTS: TranscriptSegment[] = (() => {
    let start = 0;
    return CAPTIONS.map(text => {
        const duration = Math.max(2, Math.round(text.split(/\s+/).length * SECONDS_PER_WORD));
        const segment = { start, duration, text };
        start += duration;
        return segment;
    });
})();

export const EVAL_TRANSCRIPT = CAPTIONS.join(' ');
