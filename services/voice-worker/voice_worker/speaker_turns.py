"""Refine ASR sentences at word boundaries using independent acoustic evidence.

Candidate keys are local hypotheses, never confirmed identities. Final identity
still requires the ordinary longer-duration voiceprint match. Cloud speaker IDs
must not pool acoustically unchecked sentences into one identity.
"""
import copy
import math


def timed_words(sentence):
    words = sentence.get('words')
    start, end = sentence.get('begin_time'), sentence.get('end_time')
    if not isinstance(words, list) or not words or not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
        return None
    previous = start
    for word in words:
        if not isinstance(word, dict) or not isinstance(word.get('text'), str):
            return None
        begin, finish = word.get('begin_time'), word.get('end_time')
        if any(isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value)
               for value in (begin, finish)) or not start <= begin <= finish <= end or begin < previous:
            return None
        previous = begin  # Punctuation can share the preceding word's interval.
    if ''.join(word['text'] for word in words) != sentence.get('text'):
        return None  # Never invent missing text or replace the provider's wording.
    return words


def split_sentence(sentence, candidate):
    words = timed_words(sentence)
    if not words:
        return [sentence]
    boundaries = []
    for index in range(1, len(words)):
        left, right = words[index - 1], words[index]
        boundary = right['begin_time']
        if not right['text'].strip() or not any(char.isalnum() for char in right['text']):
            continue
        # Do not cut through overlapping words/punctuation or classify phonemes
        # too short to provide even provisional speaker-change evidence.
        if left['end_time'] > boundary or boundary - sentence['begin_time'] < 600 or sentence['end_time'] - boundary < 600:
            continue
        before = candidate(max(sentence['begin_time'], boundary - 1500), boundary)
        after = candidate(boundary, min(sentence['end_time'], boundary + 1500))
        if before is not None and after is not None and before != after:
            boundaries.append(index)
    if not boundaries:
        return [sentence]
    # Adjacent boundary proposals can surround one very short word. Keep the
    # first stable boundary and require a usable interval before another cut.
    cuts, previous = [], sentence['begin_time']
    for index in boundaries:
        boundary = words[index]['begin_time']
        if boundary - previous >= 600:
            cuts.append(index)
            previous = boundary
    parts, first, start = [], 0, sentence['begin_time']
    for stop in [*cuts, len(words)]:
        end = words[stop]['begin_time'] if stop < len(words) else sentence['end_time']
        part_words = words[first:stop]
        parts.append({**sentence, 'begin_time': start, 'end_time': end,
                      'text': ''.join(word['text'] for word in part_words), 'words': part_words})
        first, start = stop, end
    return parts


def refine_result(result, candidate):
    refined = copy.deepcopy(result)
    groups, counter = {}, 0
    for transcript in refined.get('transcripts', []):
        sentences = []
        for sentence in transcript.get('sentences', []):
            for part in split_sentence(sentence, candidate):
                start, end = part['begin_time'], part['end_time']
                key = candidate(start, min(end, start + 30000)) if end - start >= 600 else None
                # Group only independently verified compatible hypotheses. An
                # unknown sentence can never borrow its neighbour's identity.
                if key is None:
                    group = 'local:unknown:' + str(counter)
                else:
                    group = groups.setdefault(key, 'local:voice:' + str(len(groups)))
                sentences.append({**part, 'speaker_id': group})
                counter += 1
        transcript['sentences'] = sentences
    refined['local_speaker_turns_version'] = 1
    return refined
