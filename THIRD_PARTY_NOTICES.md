# Third-party notices

## Earlier releases (v1.0.0 to v1.12.0) and zalo-agent-cli

naota-zalo v1.0.0 to v1.12.0 were built on a fork of **zalo-agent-cli** by Phuc Minh Pham
(https://github.com/PhucMPham/zalo-agent-cli), released under the MIT License. Those releases stay
downloadable from this repository's tags and history, so the original notice is kept here for them:

```
MIT License

Copyright (c) 2026

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

From v1.13.0 the code was rewritten from scratch for NAOTA and no longer contains zalo-agent-cli code.
It keeps the same commands, MCP tools and data folder (`~/.zalo-agent-cli`), so existing sign-ins keep working.

## Libraries installed from npm

zca-js, the MCP SDK and the other packages listed in `package.json` are installed by npm and are not
copied into this repository. Each keeps its own license.
