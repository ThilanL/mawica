#!/bin/bash
# HW4-B5 evaluation (local only, not used by the app): composite the segmented person from a local holo.mp4 (premultiplied colour plane,
# 16 px guard, limited-range alpha plane) onto a branded Mawica gradient, and compare size and encode time with flat.mp4.
# Input: storage/holowish-preview/<clip>/{holo,flat}.mp4 (git-ignored local renders). Output: tmp/b5/branded/. Results: HW4-B5 report.
set -u
out=tmp/b5/branded
printf "clip,plane,frames,flat_bytes,branded_bytes,size_ratio,encode_s,mean_bg_fraction\n"
for d in storage/holowish-preview/*/; do
  n=$(basename "$d"); h="$d/holo.mp4"; fl="$d/flat.mp4"
  [ -f "$h" ] || continue
  read W HH <<<"$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 "$h" | tr , ' ')"
  H=$(( (HH - 16) / 2 ))
  frames=$(ffprobe -v error -count_packets -select_streams v:0 -show_entries stream=nb_read_packets -of csv=p=0 "$h")
  t0=$(python3 -c 'import time;print(time.time())')
  ffmpeg -nostdin -hide_banner -loglevel error -y -i "$h" -filter_complex "\
    gradients=s=${W}x${H}:c0=0x170f24:c1=0x3b2a5a:x0=0:y0=0:x1=${W}:y1=${H}:nb_colors=2:speed=0.00001:r=30,format=gbrp[bg];\
    [0:v]split[a][b];[a]crop=${W}:${H}:0:0,scale=in_range=tv:in_color_matrix=bt709:out_range=pc,format=gbrp[c];\
    [b]crop=${W}:${H}:0:$((H+16)),scale=in_range=tv:out_range=pc,format=gray[al];\
    [c][al]alphamerge,unpremultiply=inplace=1[fg];[bg][fg]overlay=shortest=1:format=gbrp,scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709[v]" \
    -map "[v]" -map 0:a? -c:v libx264 -profile:v high -preset veryfast -crf 23 -pix_fmt yuv420p -c:a copy -movflags +faststart "$out/$n-branded.mp4" || { echo "$n,FAILED"; continue; }
  t1=$(python3 -c 'import time;print(time.time())')
  bgfrac=$(ffmpeg -nostdin -hide_banner -i "$h" -vf "crop=${W}:${H}:0:$((H+16)),scale=in_range=tv:out_range=pc,format=gray,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-" -f null - 2>/dev/null | awk -F= '/YAVG/{s+=$2;c++} END{printf "%.3f", 1 - s/c/255}')
  fb=$(stat -f %z "$fl"); bb=$(stat -f %z "$out/$n-branded.mp4")
  printf "%s,%sx%s,%s,%s,%s,%.2f,%.1f,%s\n" "$n" "$W" "$H" "$frames" "$fb" "$bb" "$(echo "$bb/$fb" | bc -l)" "$(echo "$t1-$t0" | bc -l)" "$bgfrac"
done
