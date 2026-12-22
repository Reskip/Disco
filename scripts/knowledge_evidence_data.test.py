import hashlib
import importlib.util
import io
import json
import pathlib
import struct
import unittest
import zipfile
import zlib
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    'knowledge_evidence_data', pathlib.Path(__file__).with_name('knowledge_evidence_data.py'))
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


def encode(value):
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode()
    return json.dumps(value).encode()


def sha(value):
    return hashlib.sha256(encode(value)).hexdigest()


def archive(parts, scope='', corrupt=None):
    data = {key: encode(value) for key, value in parts.items()}
    records = {key: dict(sha256=sha(v), bytes=len(v)) for key, v in data.items()}
    if corrupt:
        records[corrupt]['sha256'] = '0' * 64
    if scope:
        records = dict(current_results=scope, files=[dict(path=k, **v) for k, v in records.items()])
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('metadata.unknown', encode(records))
        for key, body in data.items():
            z.writestr(key, body)
    return stream.getvalue()


def gps():
    start = '2024-01-01T23:59:30Z'
    end = '2024-01-02T00:02:00Z'
    original = ('global_index,status,export_point_id,latitude,longitude,output_latitude,output_longitude,'
                'time,output_time,time_kind\n'
                f'0,original_gps_coordinate,0,11,22,11,22,{start},{start},original_timestamp\n'
                f'1,original_gps_coordinate,2,12,23,12,23,{end},{end},original_timestamp\n')
    export = ('point_id,source_global_index,time,coordinate_kind,time_kind,gap_id,latitude,longitude\n'
              f'0,0,{start},original_gps_coordinate,original_timestamp,,11,22\n'
              '1,,2024-01-02T00:01:00Z,gap_reconstruction,estimated_gap_time,8,11.5,22.5\n'
              f'2,1,{end},original_gps_coordinate,original_timestamp,,12,23\n')
    values = dict(input_points=2, output_points=3, gap_intervals=1, retained_source_points=2,
                  unchanged_original_coordinates=2, modified_source_coordinates=0, excluded_source_points=0,
                  original_source_times_retained=2, estimated_source_times=0, reconstructed_gap_points=1)
    gap = dict(gap_id=8, duration_s=150, added_points=1, from_global_index=0, to_global_index=1,
               reference_length_m=1520.8, all_added_times_estimated=True)
    return {'run/x': original, 'run/y': export, 'run/z': values, 'run/a': [gap],
            'old/z': dict(values, gap_intervals=13), 'unused': b'unchanged'}


def rail():
    trip = [['East', 'West', 'T'], ['West', 'South', 'T']]
    missing = [['X', 'Y', 'T']]
    before = dict(edges=[['South', 'West', 'T']] + missing)
    after = dict(edges=before['edges'] + [trip[0]])
    delta = dict(before_unique_edges=2, after_unique_edges=3, journey_unique_edges=2,
                 added_unique_edges=1, already_covered_journey_edges=1, matched_before=1, matched_after=2,
                 added_edges=[trip[0]], removed_edges=[], graph_edges=9, unmapped_before=missing,
                 unmapped_after=missing, route_direction_preserved_in_audit_only=True,
                 coverage_includes_tunnel_railway=True)

    def metrics(n):
        return dict(edge_total=9, covered_edges_matched=n, reported_unique_edges=n + 1,
                    unmapped_reported_edges=1, uncovered_graph_edges=9 - n, edge_coverage_rate=n / 9,
                    by_class={'T': dict(covered=n, total=9)})
    summary = dict(previous_coverage_sha256=sha(before), coverage_sha256=sha(after), metrics=metrics(2),
                   previous_metrics=metrics(1), delta=delta)
    review = {'from': 'East', 'to': 'South', 'ordered_graph_edges': trip, 'coverage_addition_authorized': True,
              'route_review_status': 'accepted_line_level_reference'}
    stations = [dict(name=s, route_chainage_m=m) for s, m in [('East', 0), ('West', 10), ('South', 20)]]
    path = dict(full_reference_length_m=20, kept_reference_length_m=19, excluded_length_m=1,
                steps=[dict(length_m=16, exclusion_reasons=[]), dict(length_m=1, exclusion_reasons=['tunnel=yes']),
                       dict(length_m=3, exclusion_reasons=[])],
                station_context_checks=stations, construction_not_measurement=True)
    return dict(h=before, i=after, s=summary, d=delta, p=path, j=review,
                snapshot=dict(review, extra_provenance='not emitted'))


class ArchiveDataTests(unittest.TestCase):
    def reject(self, blob):
        self.assertEqual(reader.analyze(blob), {'blocks': []})

    def test_only_attach_one_manifest_verified_report_with_matching_format_and_scope(self):
        def chunk(tag, data):
            return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data))
        image = (reader.PNG + chunk(b'IHDR', struct.pack('>II5B', 1, 1, 8, 2, 0, 0, 0)) +
                 chunk(b'IDAT', zlib.compress(b'\x00\x00\x00\x00')) + chunk(b'IEND', b''))
        for factory, scope, suffix in [(gps, 'run/', '_处理对照.png'), (rail, '', '_去隧道预览.png')]:
            key = scope + 'sample' + suffix
            data = {**factory(), key: image}
            original = reader.analyze(archive(factory(), scope))
            verified = reader.analyze(archive(data, scope))
            self.assertEqual(verified, {**original, 'mapHash': sha(image)})
            self.reject(archive(data, scope, corrupt=key))
            for other in ({**data, 'extra': image}, {**data, 'different.png': image},
                          {**data, key: image[:-3]}, {**factory(), scope + 'other.png': image}):
                self.assertEqual(reader.analyze(archive(other, scope)), original)

    def test_gaps_from_fields_only_with_nonstandard_names_midnight_and_inactive_snapshot(self):
        block, = reader.analyze(archive(gps(), 'run/'))['blocks']
        self.assertEqual(block['kind'], 'gaps')
        self.assertEqual(block['gaps'], [dict(gap=8, duration=150, added=1, km=1.5208,
                                              times=['23:59:30', '00:02:00'])])
        self.assertEqual(block['pauseSeconds'], 120)
        self.assertIn('实际是否停车未知', block['caption'])
        self.assertNotIn('2024', json.dumps(block))

    def test_reject_inconsistent_records_even_with_recomputed_manifest(self):
        for changes in (dict(duration_s=120), dict(added_points=True), dict(added_points=2),
                        dict(from_global_index=1), dict(all_added_times_estimated=False),
                        dict(reference_length_m=float('nan'))):
            data = gps()
            data['run/a'][0].update(changes)
            self.reject(archive(data, 'run/'))
        data = gps()
        data['run/y'] = data['run/y'].replace('estimated_gap_time', 'original_timestamp')
        self.reject(archive(data, 'run/'))
        self.reject(archive(gps()))  # ambiguous metrics without current_results

    def test_coverage_uses_exact_snapshot_hashes_and_undirected_segments(self):
        block, = reader.analyze(archive(rail()))['blocks']
        self.assertEqual(block['kind'], 'coverage')
        self.assertEqual(block['edges'], ['East', 'West', 'South'])
        self.assertEqual(block['covered'], [1])
        self.assertEqual((block['before'], block['total'], block['tunnel']), (1, 9, 1))
        self.assertEqual(block['snapshot'], {
            'recordedBefore': 2, 'recordedAfter': 3,
            'unmatched': [{'from': 'X', 'to': 'Y', 'line': 'T'}],
            'classes': [{'line': 'T', 'total': 9, 'before': 1, 'after': 2}],
        })
        self.assertNotIn('extra_provenance', json.dumps(block))

    def test_validate_each_line_class_and_exclude_unmatched_records_from_both_snapshots(self):
        data = rail()
        for field in ('metrics', 'previous_metrics'):
            by_class = data['s'][field]['by_class']
            by_class['T']['total'] = 6
            by_class['Q'] = dict(total=3, covered=0, rate=0)
        block, = reader.analyze(archive(data))['blocks']
        self.assertEqual(block['snapshot']['classes'], [
            dict(line='Q', total=3, before=0, after=0),
            dict(line='T', total=6, before=1, after=2)])
        data['s']['metrics']['by_class']['Q']['rate'] = 0.5
        self.reject(archive(data))
        data['s']['metrics']['by_class']['Q']['rate'] = 0
        data['s']['metrics']['by_class']['Q']['covered'] = 1
        self.reject(archive(data))

    def test_ambiguous_tunnel_location_does_not_create_a_false_marker(self):
        data = rail()
        del data['p']['station_context_checks'][1]['route_chainage_m']
        block, = reader.analyze(archive(data))['blocks']
        self.assertNotIn('tunnel', block)

    def test_inconsistent_route_counts_approval_or_geometry_with_good_hashes(self):
        for key, changes in [('snapshot', dict(coverage_addition_authorized=False)),
                             ('s', dict(previous_coverage_sha256='a' * 64)),
                             ('p', dict(excluded_length_m=2)),
                             ('d', dict(added_unique_edges=2)),
                             ('d', dict(removed_edges=[['A', 'B', 'T']])),
                             ('d', dict(graph_edges=15))]:
            data = rail()
            data[key].update(changes)
            self.reject(archive(data))

    def test_zip_limits_corruption_and_path_filter(self):
        blob = archive(gps(), 'run/')
        for bad in (b'bad', blob[:-5], b'junk' + blob, archive(gps(), 'run/', corrupt='unused')):
            self.reject(bad)
        for name in ('../traverse', 'RUN/X', 'D:/X', 'sub\\entry', '/abs'):
            self.reject(archive({**gps(), name: '{}'}, 'run/'))
        for key in ('MAX_FILES', 'MAX_MEMBER', 'MAX_TOTAL', 'MAX_INPUT', 'MAX_JSON', 'MAX_JSON_TOTAL',
                    'MAX_ROWS', 'MAX_ROW'):
            with patch.object(reader, key, 1):
                self.reject(blob)


if __name__ == '__main__':
    unittest.main()

