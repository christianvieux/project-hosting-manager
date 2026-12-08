# ChapterList catalog completion

All 30 curated entries have cover images. The seven manga entries retain
their original titles and editions. Public-domain and CC0 illustrations
from Wikimedia Commons accompany the manga entries. The interface labels
them as catalog illustrations, and the credits identify each work,
creator, and license.

The app matches a reviewed illustration by title, author, and edition
date when a manga record has an empty cover field. The existing catalog
IDs, database fields, reviews, and bookshelf records need no migration.
The previous 23 cover sources are unchanged.

| Artifact | SHA-256 |
| --- | --- |
| Packaging source manifest | 0c021456561c88680fbcbd85dc643e526ada3b281fbaf8c0c1475701e7c77208 |
| OCI image manifest | 6da1775dc2ff66bb8e51f55d129c3bf299cd3697c55a08e9d9aeba71fe85128c |
| Docker release archive | 6d3a20bfd791800c85c66e12eff9aa719c42787163e21bf38cbed4cdd524ca93 |
| PHM release contract | eb1e82e119aa91652c98c302859452db4bffb739d8d37dca0be80c347ed8217c |

The [previous ChapterList release](chapterlist-cover-restoration.md)
records the unchanged frontend, backend, and PHM build tools revisions.
The operator workspace retains the reviewed packaging source and the
prior archive for [rollback](../operations.md#update-roll-back-or-unpublish).
