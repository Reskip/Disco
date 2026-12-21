"""Validate a single owner-authorized archive on stdin, emit inert reader blocks.

The caller owns authorization and must verify the upload hash. A self-contained
manifest provides internal consistency, never proof of authorship. Nothing is
extracted to disk, executed, dereferenced, or sent to a model.
"""
import csv
import hashlib
import io
import json
import math
import re
import stat
import struct
import sys
import unicodedata
import zipfile
import zlib
from collections import Counter
from datetime import datetime, timezone

MAX_INPUT = 64 << 20
MAX_TOTAL = 256 << 20
MAX_MEMBER = 64 << 20
MAX_FILES = 2048
MAX_JSON = 2 << 20
MAX_JSON_TOTAL = 12 << 20
MAX_ROWS = 250_000
MAX_CONTROLS = 1024
MAX_ROW = 64 << 10
# Reader scenario only. Never recorded as an observed stop.
PAUSE_SECONDS = 120
PNG = b'\x89PNG\r\n\x1a\n'


def require(ok):
    if not ok:
        raise ValueError("invalid or inconsistent archive")


def number(value):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0)
    return value


def count(value):
    require(type(value) is int and 0 <= value < 2**53)
    return value


def index(value):
    require(re.fullmatch(r'0|[1-9]\d*', value, flags=re.ASCII))
    return count(int(value))


def unique(pairs):
    result = {}
    for k, value in pairs:
        require(k not in result)
        result[k] = value
    return result


def one(items):
    item, = items
    return item


def structure(blob):
    # Before ZipFile allocates ZipInfo objects, bound central directory sizes
    # and reject split, ZIP64 and prepended executable containers.
    require(22 <= len(blob) <= MAX_INPUT and blob.startswith(b'PK\x03\x04'))
    pos = blob.rfind(b'PK\x05\x06', max(0, len(blob) - 65557))
    require(pos >= 0)
    _, disk, start, local, total, size, offset, note = struct.unpack_from('<4s4H2IH', blob, pos)
    require(disk == start == 0 and 0 < local == total <= MAX_FILES)
    require(offset + size == pos and pos + 22 + note == len(blob))
    require(pos < 20 or blob[pos-20:pos-16] != b'PK\x06\x07')
    for _ in range(total):
        require(blob[offset:offset + 4] == b'PK\x01\x02')
        offset += 46 + sum(struct.unpack_from('<3H', blob, offset + 28))
    require(offset == pos)


def members(archive):
    result = {}
    names = set()
    total = 0
    for info in archive.infolist():
        name = info.filename
        safe = unicodedata.normalize('NFKC', name).casefold().rstrip('/')
        require(name == info.orig_filename and not re.search(r'[\\:\x00-\x1f]', safe))
        require(all(part not in ('', '.', '..') for part in safe.split('/')))
        require(safe not in names and not stat.S_ISLNK(info.external_attr >> 16))
        names.add(safe)
        require(not info.flag_bits & 1 and info.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED))
        require(info.file_size <= MAX_MEMBER)
        total += info.file_size
        require(total <= MAX_TOTAL)
        if info.is_dir():
            require(not info.file_size)
        else:
            result[name] = info
    return result


def manifest(value, names):
    """Accept a complete by-path manifest or a complete list with a results scope."""
    if not isinstance(value, dict):
        return
    if isinstance(value.get('files'), list) and 'current_results' in value:
        scope = value['current_results']
        require(isinstance(scope, str) and scope.endswith('/') and scope.strip('/'))
        items = unique((item['path'], item) for item in value['files'])
    else:
        items = value
        scope = ''
    if items.keys() != names:
        return
    for item in items.values():
        require(count(item['bytes']) <= MAX_MEMBER and re.fullmatch('[0-9a-f]{64}', item['sha256']))
    return items, scope


def report_image(archive, candidates, scope, hashes):
    # A lone image is not enough. It must be in the current result set and
    # have the producer's report suffix. Don't guess between competing PNGs.
    if len(candidates) != 1:
        return None
    path = candidates[0]
    suffix = '_处理对照.png' if scope else '_去隧道预览.png'
    if not path.endswith(suffix) or path.rpartition('/')[0] != scope.rstrip('/'):
        return None
    with archive.open(path) as handle:
        if handle.read(8) != PNG:
            return None
        first = True
        pixels = False
        while chunk := handle.read(8):
            if len(chunk) != 8:
                return None
            length, tag = struct.unpack('>I4s', chunk)
            if length > MAX_MEMBER:
                return None
            if first and (tag != b'IHDR' or length != 13):
                return None
            if not first and tag == b'IHDR':
                return None
            payload = handle.read(length)
            if len(payload) != length:
                return None
            crc = zlib.crc32(payload, zlib.crc32(tag))
            if handle.read(4) != struct.pack('>I', crc):
                return None
            if first:
                width, height = struct.unpack_from('>II', payload)
                if not (0 < width * height <= 64_000_000):
                    return None
                first = False
            if tag == b'IDAT' and length:
                pixels = True
            if tag == b'IEND':
                return hashes[path] if pixels and not length and not handle.read(1) else None
    return None


def read_verified(archive):
    """Sniff by type, validate *all* members, then expose only active data."""
    files = members(archive)
    hashes, docs, tables = {}, {}, {}
    pngs = []
    json_total = 0
    for path, info in files.items():
        h = hashlib.sha256()
        with archive.open(info) as handle:
            head = handle.read(4096)
            if head.startswith(PNG) or path.casefold().endswith('.png'):
                pngs.append(path)
            h.update(head)
            sample = head.removeprefix(b'\xef\xbb\xbf').lstrip()
            parse = info.file_size <= MAX_JSON and sample.startswith((b'{', b'['))
            if parse:
                json_total += info.file_size
                require(json_total <= MAX_JSON_TOTAL)
                body = bytearray(head)
            elif b',' in head:
                try:
                    header = next(csv.reader([head.splitlines()[0].decode('utf-8-sig')]))
                    tables[path] = set(header)
                except (IndexError, UnicodeError, csv.Error):
                    pass
            while chunk := handle.read(128 << 10):
                h.update(chunk)
                if parse:
                    body.extend(chunk)
        hashes[path] = h.hexdigest()
        if parse:
            try:
                docs[path] = json.loads(body.decode('utf-8-sig'), object_pairs_hook=unique)
            except (json.JSONDecodeError, UnicodeError):
                continue
    items, scope = one(m for path, value in docs.items()
                       if (m := manifest(value, files.keys() - {path})))
    for path, item in items.items():
        require(files[path].file_size == item['bytes'] and hashes[path] == item['sha256'])
    active = {path for path in items if path.startswith(scope)}
    return ({hashes[p]: docs[p] for p in active if p in docs},
            {p: tables[p] for p in active if p in tables},
            report_image(archive, pngs, scope, hashes), bool(scope))


def has(doc, *fields):
    return isinstance(doc, dict) and all(k in doc for k in fields)


def records(archive, path):
    # Audit records are single-line CSV. Refuse multiline fields and pathological
    # numbers of empty columns before csv can allocate a large list for one row.
    def lines(data):
        while line := data.readline(MAX_ROW + 1):
            require(len(line) <= MAX_ROW and line.count(b',') < 256)
            values = next(csv.reader([line.decode('utf-8-sig').rstrip('\r\n')], strict=True))
            if values:
                yield values
    with archive.open(path) as data:
        reader = lines(data)
        fields = next(reader)
        require(len(fields) == len(set(fields)))
        for i, values in enumerate(reader):
            require(i < MAX_ROWS and len(values) == len(fields))
            yield dict(zip(fields, values))


def utc(text):
    value = datetime.fromisoformat(text.replace('Z', '+00:00'))
    require(value.tzinfo is not None)
    return value.astimezone(timezone.utc)


def retained(rows, counts):
    for i, row in enumerate(rows):
        require(index(row['global_index']) == i)
        state = row['status']
        counts[state] += 1
        if state == 'excluded_anomaly':
            require(not row['export_point_id'])
            continue
        require(state in ('original_gps_coordinate', 'locally_corrected_gps'))
        if state == 'original_gps_coordinate':
            require(row['latitude'] == row['output_latitude'] and row['longitude'] == row['output_longitude'])
        if row['time_kind'] == 'original_timestamp':
            require(utc(row['time']) == utc(row['output_time']))
        else:
            require(row['time_kind'] == 'estimated_anomalous_timestamp')
        yield row


def gaps_block(archive, docs, tables):
    metrics = one(v for v in docs if has(v, 'input_points', 'output_points', 'gap_intervals'))
    audit = one(v for v in docs if isinstance(v, list) and v and has(v[0], 'gap_id', 'added_points', 'duration_s'))
    require(0 < len(audit) == count(metrics['gap_intervals']) <= MAX_CONTROLS)
    checks = unique((count(row['gap_id']), row) for row in audit)
    original_path = one(k for k, fields in tables.items()
                        if {'global_index', 'status', 'output_time', 'export_point_id'} <= fields)
    export_path = one(k for k, fields in tables.items()
                      if {'source_global_index', 'point_id', 'gap_id', 'coordinate_kind'} <= fields)
    counts = Counter()
    originals = retained(records(archive, original_path), counts)
    gaps = []
    previous = left = current = None
    added = 0
    for i, point in enumerate(records(archive, export_path)):
        timestamp = utc(point['time'])
        require(index(point['point_id']) == i and (previous is None or timestamp > previous))
        require(abs(float(point['latitude'])) <= 90 and abs(float(point['longitude'])) <= 180)
        previous = timestamp
        mode = point['time_kind']
        counts[mode] += 1
        if point['gap_id']:
            require(left and left[2] == 'original_timestamp' and not point['source_global_index'])
            require(mode == 'estimated_gap_time')
            require(point['coordinate_kind'] == 'gap_reconstruction')
            gap = index(point['gap_id'])
            require(gap in checks and (current is None or current == gap))
            current = gap
            added += 1
            continue
        source = next(originals)
        require(point['source_global_index'] == source['global_index'] and point['point_id'] == source['export_point_id'])
        require(point['coordinate_kind'] == source['status'] and mode == source['time_kind'])
        for k in ('latitude', 'longitude', 'time'):
            require(point[k] == source['output_' + k])
        right = index(source['global_index'])
        if current is not None:
            row = checks.pop(current)
            require(mode == 'original_timestamp')
            require(count(row['from_global_index']) == left[0] and count(row['to_global_index']) == right)
            require(count(row['added_points']) == added and row['all_added_times_estimated'] is True)
            seconds = number(row['duration_s'])
            km = number(row['reference_length_m']) / 1000
            require(abs((timestamp - left[1]).total_seconds() - seconds) < .003 and round(seconds, 3) > 0)
            require(math.isfinite(km * 3600 / seconds))
            gaps.append(dict(gap=current, duration=round(seconds, 3), km=round(km, 6), added=added,
                             times=[t.strftime('%H:%M:%S') for t in (left[1], timestamp)]))
            current, added = None, 0
        left = right, timestamp, mode
    require(not checks and next(originals, None) is None)
    kept = counts['locally_corrected_gps'] + counts['original_gps_coordinate']
    totals = dict(input_points=kept + counts['excluded_anomaly'], retained_source_points=kept,
                  output_points=kept + counts['estimated_gap_time'], excluded_source_points=counts['excluded_anomaly'],
                  unchanged_original_coordinates=counts['original_gps_coordinate'],
                  modified_source_coordinates=counts['locally_corrected_gps'],
                  original_source_times_retained=counts['original_timestamp'],
                  estimated_source_times=counts['estimated_anomalous_timestamp'],
                  reconstructed_gap_points=counts['estimated_gap_time'])
    require(all(count(metrics[k]) == n for k, n in totals.items()))
    return dict(kind='gaps', version=1, gaps=gaps, pauseSeconds=PAUSE_SECONDS,
                caption='补点时间为估算值。停车 2 分钟仅用于比较行驶均速，实际是否停车未知。')

def edge(row):
    require(type(row) is list and len(row) == 3)
    for field in row:
        require(type(field) is str and len(field) <= 100 and field.strip() == field and
                re.fullmatch(r'[\w· .()（）-]+', field))
    a, b, kind = row
    require(a != b)
    return min(a, b), max(a, b), kind


def edges(rows):
    require(type(rows) is list)
    values = set(map(edge, rows))
    require(len(rows) == len(values))
    return values


def validate_metrics(metrics, matched, total, missing):
    require(count(metrics['edge_total']) == total)
    require(count(metrics['covered_edges_matched']) == len(matched))
    require(count(metrics['reported_unique_edges']) == len(matched) + len(missing))
    require(count(metrics['unmapped_reported_edges']) == len(missing))
    require(count(metrics['uncovered_graph_edges']) == total - len(matched))
    require(math.isclose(number(metrics['edge_coverage_rate']), len(matched) / total))
    by_class = metrics['by_class']
    sizes = {key: count(item['total']) for key, item in by_class.items()}
    require(sum(sizes.values()) == total)
    histogram = Counter(kind for _, _, kind in matched)
    require(histogram.keys() <= sizes.keys())
    for kind, size in sizes.items():
        require(bool(re.fullmatch(r'[\w· .()（）-]{1,100}', kind)) and kind == kind.strip())
        require(count(by_class[kind]['covered']) == histogram[kind] <= size)
        if size and 'rate' in by_class[kind]:
            require(math.isclose(number(by_class[kind]['rate']), histogram[kind] / size))
    return sizes


def tunnel_segment(audit):
    """Only mark a gap if the deleted geometry falls within one known interval."""
    full = number(audit['full_reference_length_m'])
    kept = number(audit['kept_reference_length_m'])
    excluded = number(audit['excluded_length_m'])
    require(kept > 0 and abs(full - kept - excluded) < .01)
    distance = removed = 0
    spans = []
    for item in audit['steps']:
        length = number(item['length_m'])
        require(type(item['exclusion_reasons']) is list)
        if item['exclusion_reasons']:
            removed += length
            if 'tunnel=yes' in item['exclusion_reasons']:
                spans.append((distance, distance + length))
        distance += length
    require(abs(full - distance) < .01 and abs(removed - excluded) < .01)
    chain = [station.get('route_chainage_m') for station in audit['station_context_checks']]
    known = [number(k) for k in chain if k is not None]
    require(sorted(known) == known and all(k <= full + .01 for k in known))
    if spans:
        for i, (a, b) in enumerate(zip(chain, chain[1:])):
            if a is not None and b is not None and a <= spans[0][0] and spans[-1][1] <= b:
                return i


def coverage_block(docs):
    values = docs.values()
    summary = one(v for v in values if has(v, 'metrics', 'previous_metrics', 'previous_coverage_sha256'))
    delta = one(v for v in values if has(v, 'added_edges', 'graph_edges', 'unmapped_before'))
    path = one(v for v in values if has(v, 'station_context_checks', 'full_reference_length_m'))
    # A published review and its snapshot can differ in provenance metadata.
    # Only collapse them if every journey fact used here agrees.
    fields = ('ordered_graph_edges', 'coverage_addition_authorized', 'from', 'to', 'route_review_status')
    reviews = [{k: v[k] for k in fields} for v in values if has(v, *fields)]
    review = reviews[0]
    require(all(item == review and item['coverage_addition_authorized'] is True for item in reviews))
    require(review['route_review_status'] == 'accepted_line_level_reference')
    require(path['construction_not_measurement'] is True)
    require(delta == summary['delta'] and delta['route_direction_preserved_in_audit_only'] is True)
    before = edges(docs[summary['previous_coverage_sha256']]['edges'])
    after = edges(docs[summary['coverage_sha256']]['edges'])
    missing = edges(delta['unmapped_before'])
    require(missing == edges(delta['unmapped_after']) and missing <= before <= after)
    require(delta['removed_edges'] == [] and edges(delta['added_edges']) == after - before)
    trip = review['ordered_graph_edges']
    require(0 < len(trip) <= MAX_CONTROLS)
    journey = edges(trip)
    require(len({kind for _, _, kind in journey}) == 1)
    require(journey <= after - missing and journey - before == after - before)
    names = [item['name'] for item in path['station_context_checks']]
    require(len(names) == len(trip) + 1 and review['from'] == names[0] and review['to'] == names[-1])
    require(all(row[:2] == names[i:i+2] for i, row in enumerate(trip)))
    total = count(delta['graph_edges'])
    require(total > 0)
    new, old = after - missing, before - missing
    for scope, matched in (('before', old), ('after', new)):
        if 'coverage_rate_' + scope in delta:
            require(math.isclose(number(delta['coverage_rate_' + scope]), len(matched) / total))
    expected = dict(before_unique_edges=len(before), after_unique_edges=len(after),
                    journey_unique_edges=len(journey), added_unique_edges=len(after - before),
                    matched_before=len(old), matched_after=len(new),
                    already_covered_journey_edges=len(journey & before))
    require(all(count(delta[k]) == n for k, n in expected.items()))
    sizes = validate_metrics(summary['metrics'], new, total, missing)
    require(sizes == validate_metrics(summary['previous_metrics'], old, total, missing))
    old_counts = Counter(kind for _, _, kind in old)
    new_counts = Counter(kind for _, _, kind in new)
    # Only emit the unchanged set of unmatched intervals and verified counts.
    # The full history of a user's travel remains in the authorized archive.
    snapshot = dict(
        recordedBefore=len(before), recordedAfter=len(after),
        unmatched=[{'from': a, 'to': b, 'line': kind} for a, b, kind in delta['unmapped_after']],
        classes=[dict(line=kind, total=sizes[kind], before=old_counts[kind], after=new_counts[kind])
                 for kind in sorted(sizes)])
    result = dict(kind='coverage', version=1, edges=names, before=len(old), total=total,
                  snapshot=snapshot,
                  covered=[i for i, row in enumerate(trip) if edge(row) in old],
                  caption='按同一线路类别的无向区间去重，仅统计与路网匹配的区间。站名表示区间端点。')
    tunnel = tunnel_segment(path)
    if tunnel is not None and delta['coverage_includes_tunnel_railway'] is True:
        result['tunnel'] = tunnel
    return result


def analyze(blob):
    """Fail closed on truncated, unrecognized, ambiguous or inconsistent data."""
    try:
        structure(blob)
        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            docs, tables, report, scoped = read_verified(archive)
            gps = any(has(v, 'input_points', 'output_points', 'gap_intervals') for v in docs.values())
            rail = any(has(v, 'metrics', 'previous_metrics', 'previous_coverage_sha256') for v in docs.values())
            require(gps != rail)
            block = gaps_block(archive, docs.values(), tables) if gps else coverage_block(docs)
            result = {'blocks': [block]}
            if report and scoped == gps:
                result['mapHash'] = report
            return result
    except (ValueError, KeyError, TypeError, IndexError, StopIteration, AttributeError,
            OSError, OverflowError, RuntimeError, EOFError, struct.error, csv.Error,
            zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error):
        return {'blocks': []}


if __name__ == '__main__':
    payload = analyze(sys.stdin.buffer.read(MAX_INPUT + 1))
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8'))

