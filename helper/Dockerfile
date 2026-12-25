# go2rtc and ffmpeg come with the first line. The helper adds one file, and a folder for the cameras.
FROM alexxit/go2rtc:1.10.0
RUN apk add --no-cache nodejs \
 && mkdir /data && chown 1000:1000 /data && chmod 700 /data \
 && printf '#!/bin/sh\nexec node /helper/helper.mjs "$@"\n' > /usr/local/bin/cameras && chmod 755 /usr/local/bin/cameras
COPY helper.mjs /helper/helper.mjs
USER 1000:1000
ENTRYPOINT ["/sbin/tini", "--", "node", "/helper/helper.mjs"]
CMD []
