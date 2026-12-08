# ChapterList cover restoration

This release restores 20 book covers from the official Standard Ebooks
edition repositories. Each cover URL names a Git commit. The three
Wikimedia Commons magazine covers retain their original sources and
credits. The seven manga entries retain the text fallback pending
confirmation of image reuse permission.

The release preserves the existing SQLite mount and stored catalog
references. The app maps those references to the new HTTPS URLs in the
packaged catalog. The cover change requires no data migration or reseed.

## Release identifiers

| Input or artifact | Revision or SHA-256 |
| --- | --- |
| ChapterList backend commit | [4e52addf1b1a75e5e002e121f1ac292e834a2757](https://github.com/ajungers-ga/unit-4-collaboration-project-BackEnd/commit/4e52addf1b1a75e5e002e121f1ac292e834a2757) |
| ChapterList frontend commit | [89bb55aad499c520de2eae436f67b48703e6ab9b](https://github.com/zackaryoconnor/Reading-Tracker-Front-End/commit/89bb55aad499c520de2eae436f67b48703e6ab9b) |
| PHM build tools commit | [03888bf682431e749b3ee9b61126ee5838b988b0](https://github.com/christianvieux/project-hosting-manager/commit/03888bf682431e749b3ee9b61126ee5838b988b0) |
| Packaging source manifest | 0a47e893a41b07091c092cd62213b2d92bdd083b5e6cb170a871a5eae0f622d1 |
| OCI image manifest | 700b0fc04a5a583585e149a10f47b80bbd88727ae3bc088b86c3ea5c95987aca |
| Docker release archive | 8b077a96f9a82db90c331774f352985a0e76cff7db1527ad057135b27c57720f |
| PHM release contract | ed4b1eb24fcd4dd3323a54974dc15adaa505ab2a59953735a1889d0d65be05d0 |

The packaging digest covers the sorted list of SHA-256 checksums and
relative paths for the reviewed overlay. The source snapshot is retained
in the operator workspace alongside the release archive.

The prior release is identified by archive SHA-256
`794c339cdad1f04d778a927665163c2d70e8bc17c5028c1a8906cac5c3417745`.
Follow the [PHM rollback procedure](../operations.md#update-roll-back-or-unpublish)
to restore it.
