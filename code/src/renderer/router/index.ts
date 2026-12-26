/**
 * Lyra · index
 *
 * 渲染进程路由表：曲库、专辑、艺术家、文件夹、歌单、收藏、最近、搜索、工具、视频、设置与 TestMode。
 *
 * 维护提示：本文件属于 Lyra 的稳定模块边界，改完请跑 typecheck / lint / 对应单元测试。
 */

import { createRouter, createWebHashHistory } from 'vue-router'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/library' },
    { path: '/library', name: 'library', component: () => import('../views/LibraryView.vue') },
    { path: '/favorites', name: 'favorites', component: () => import('../views/FavoritesView.vue') },
    { path: '/recent', name: 'recent', component: () => import('../views/RecentView.vue') },
    { path: '/albums', name: 'albums', component: () => import('../views/AlbumsView.vue') },
    { path: '/artists', name: 'artists', component: () => import('../views/ArtistsView.vue') },
    { path: '/playlists', name: 'playlists', component: () => import('../views/PlaylistsView.vue') },
    { path: '/folder', name: 'folder', component: () => import('../views/FolderView.vue') },
    { path: '/video', name: 'video', component: () => import('../views/VideoView.vue') },
    { path: '/search', name: 'search', component: () => import('../views/SearchView.vue') },
    { path: '/sources', name: 'sources', component: () => import('../views/SourcesView.vue') },
    { path: '/tools', name: 'tools', component: () => import('../views/ToolsView.vue') },
    { path: '/testmode', name: 'testmode', component: () => import('../views/TestModeView.vue') },
    { path: '/settings', name: 'settings', component: () => import('../views/SettingsView.vue') },
    // 手输/旧链接带来的未知路径：回音乐库，别留一块白屏
    { path: '/:pathMatch(.*)*', redirect: '/library' }
  ]
})

export default router
