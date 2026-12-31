# Third-party material in these templates

## Kamailio routing scripts

`kamailio_pcscf/kamailio_pcscf.cfg`, `kamailio_pcscf/route/*.cfg` (and
`route/mo.cfg.tmpl`), `kamailio_icscf/kamailio_icscf.cfg.tmpl` and
`kamailio_scscf/kamailio_scscf.cfg.tmpl` (Go templates since the additional
home domains: their one-domain output is the script as it was) are the
"TelcoSuite" IMS scripts as distributed by docker_open5gs
(https://github.com/herlesupreeth/docker_open5gs), with the changes made in
the EasyIMS reference deployment. The scripts descend from the Kamailio
project's IMS examples (https://github.com/kamailio/kamailio,
`misc/examples/ims`). docker_open5gs is distributed under this licence:

    BSD 2-Clause License
    
    Copyright (c) 2020-2025, Supreeth Herle
    All rights reserved.
    
    Redistribution and use in source and binary forms, with or without
    modification, are permitted provided that the following conditions are met:
    
    1. Redistributions of source code must retain the above copyright notice, this
       list of conditions and the following disclaimer.
    
    2. Redistributions in binary form must reproduce the above copyright notice,
       this list of conditions and the following disclaimer in the documentation
       and/or other materials provided with the distribution.
    
    THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
    AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
    IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
    DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
    FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
    DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
    SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
    CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
    OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
    OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## CxDataType_Rel7.xsd

`kamailio_scscf/CxDataType_Rel7.xsd` is copied unchanged from the Kamailio
project (`misc/examples/ims/scscf/CxDataType_Rel7.xsd`). It describes the
3GPP TS 29.228 Cx user data format.

## pyHSS templates

`pyhss/default_ifc.xml.tmpl` and `pyhss/default_sh_user_data.xml.tmpl`
derive from pyHSS (https://github.com/pyhss/pyhss, AGPL-3.0-or-later).
pyHSS itself is not distributed with EasyIMS; `packaging/pyhss/install-pyhss.sh`
installs it from upstream.
