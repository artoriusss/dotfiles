# Auto-type columns for CSVs with known schemas, matched by file name.
# Columns not listed in int/str default to float; columns missing from a file are skipped.

SCHEMAS = {
    'pos_uncertainty.csv': dict(
        int={'gps_sats', 'segment_id'},
        str={'gps_fix_type', 'gps_usable', 'gps_active', 'gps_health', 'i_am_here',
             'abs_sources', 'pos_sources', 'vel_sources', 'instant_correction', 'reset'},
    ),
    'pos_uncertainty_segments.csv': dict(
        int={'segment_id'},
        str={'pos_sources', 'vel_sources', 'started_by', 'ended_by'},
    ),
    'mc_stats.csv': dict(
        int={'request_number'},
        str={'yaw_ground_truth', 'pos_ground_truth', 'gps_usable', 'module_name'},
    ),
}


@Sheet.after
def afterLoad(sheet):
    src = getattr(sheet, 'source', None)
    schema = SCHEMAS.get(getattr(src, 'name', ''))
    if not schema or not isinstance(src, Path):
        return
    for col in sheet.columns:
        if col.name in schema['int']:
            col.type = int
        elif col.name not in schema['str']:
            col.type = float
            if col.name.endswith(('_lat', '_lon')):
                col.fmtstr = '%.7f'
