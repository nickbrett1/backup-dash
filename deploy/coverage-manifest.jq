# Aggregate restic's NDJSON listing of /srv/datasets into the report the
# dashboard reads. A dataset is a directory under /srv/datasets/; a file
# sitting directly in it is not one (same rule as listDatasets in the app).
. as $all
| [
    $all[]
    | select(.type == "file" and (.path | startswith("/srv/datasets/")))
    | select(.path | ltrimstr("/srv/datasets/") | contains("/"))
    | .name = (.path | ltrimstr("/srv/datasets/") | split("/")[0])
  ] as $files
| [
    $all[]
    | select(.type == "dir" and (.path | startswith("/srv/datasets/")))
    | .path | ltrimstr("/srv/datasets/") | split("/")[0]
  ] as $dirnames
| ($files
   | group_by(.name)
   | map({name: .[0].name,
          path: ("/srv/datasets/" + .[0].name),
          items: length,
          bytes: (map(.size) | add)})) as $measured
| ([$dirnames[], ($measured[] | .name)] | unique) as $names
| [$names[] | . as $n
   | ($measured[] | select(.name == $n))
     // {name: $n, path: ("/srv/datasets/" + $n), items: 0, bytes: 0}] as $datasets
| {
    version: 1,
    source: "pipeline",
    root: "/srv",
    datasets_root: "/srv/datasets",
    snapshot: {id: $id, short_id: $short, time: $time},
    datasets: $datasets,
    totals: {
      items: ($datasets | map(.items) | add // 0),
      bytes: ($datasets | map(.bytes) | add // 0)
    }
  }
