# hx Module Exception, version 1.0

This hx Module Exception ("Exception") is an additional permission under section 7 of the GNU Affero General Public License, version 3 ("AGPLv3"). It applies to the parts of hx that are licensed under AGPLv3 (the "hx Core"). It is granted by the copyright holders of the hx Core.

This Exception supplements the [AGPLv3](LICENSE). It does not replace it.

## 0. Definitions

"@hx/sdk" means the package of that name as distributed by the copyright holders of the hx Core, under the Apache License, Version 2.0.

The "Module Interface" consists only of:

1. the items that @hx/sdk exports through the entry points declared in its `package.json`;
2. the mechanism by which an hx host loads a file named in its configuration and registers the procedures that the file exports as `procedures`; and
3. the values that the host passes to the handlers of those procedures, used as described by the types that @hx/sdk exports.

An "Independent Module" is a work that:

1. interacts with the hx Core only through the Module Interface; and
2. is not otherwise based on the hx Core. In particular, it contains no code copied or adapted from the hx Core.

Using the language runtime, or libraries that are not part of the hx Core, does not affect whether a work is an Independent Module.

## 1. Grant of additional permission

You have permission to load an Independent Module into an hx host, to link or combine it with the hx Core for that purpose, and to run and convey the resulting combination, without the AGPLv3 requiring the Independent Module to be licensed under it, provided that you comply with the AGPLv3 for the hx Core in that combination. You may license and convey an Independent Module, alone or together with the hx Core, under terms of your choice, including proprietary terms, subject to the licenses of any third-party material it contains.

The source code of an Independent Module is not part of the Corresponding Source of the hx Core, or of a modified version of the hx Core, including for the purposes of sections 6 and 13 of the AGPLv3.

## 2. Limits

This Exception covers Independent Modules only. It does not:

- change the license of the hx Core or of any modification to it. Modifications to the hx Core remain subject to all of the AGPLv3, including the section 13 offer of source to remote users, even if they are made to support a module;
- permit copying or adapting hx Core code, including the built-in modules, into a module licensed under other terms;
- apply to a work that reaches the hx Core by any other route, such as importing its source files or internal modules, or patching it at run time; or
- override the license of any third-party material.

## 3. Modified versions

If you modify the hx Core, you may extend this Exception to your version, but you are not obliged to. If you do not wish to, delete this Exception and the notices that refer to it from your version. As section 7 of the AGPLv3 provides, you may also remove this Exception from any copy of the hx Core that you convey.

## 4. No weakening of copyleft

This Exception does not imply any general presumption that other software is unaffected by the copyleft requirements of the AGPLv3, and it takes no position on whether a module would be covered by the AGPLv3 without it.
